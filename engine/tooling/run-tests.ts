import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { globSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

import { signalGroup } from "../src/lifecycle-supervisor.ts";
import { availableParallelism, localWorkerCap, lowerPriorityLocally } from "./local-priority.ts";
import { referenceReaders } from "./reference-readers.ts";
import { scratchRoot } from "./scratch-root.ts";

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function quotaConcurrency(available: number): number {
  if (process.platform !== "linux") return available;
  let limit = available;
  const root = "/sys/fs/cgroup";
  const membership = readText("/proc/self/cgroup")
    .split("\n")
    .find((line) => line.startsWith("0::"));
  const relativeCgroup = membership?.slice(3) ?? "/";
  let directory = resolve(root, "." + relativeCgroup);
  if (directory !== root && !directory.startsWith(root + "/")) directory = root;
  for (;;) {
    const [quota = 0, period = 0] = readText(join(directory, "cpu.max")).split(/\s+/u).map(Number);
    if (quota > 0 && period > 0) {
      limit = Math.min(limit, Math.max(1, Math.floor(quota / period)));
    }
    if (directory === root) return limit;
    directory = dirname(directory);
  }
}

function testConcurrency(setting: string): number {
  if (setting === "") {
    const quota = quotaConcurrency(availableParallelism());
    return local ? Math.min(quota, 4) : quota;
  }
  const count = Number(setting);
  if (!/^\d+$/u.test(setting) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error("AO_ENGINE_TEST_CONCURRENCY must be a positive integer");
  }
  return count;
}

export const NATIVE_TESTS = new Set([
  "src/commands/board/tick-runs-native.process.test.ts",
  "src/commands/review/git-watch-native.process.test.ts",
  "src/commands/review/read-journal-host-native.process.test.ts",
  "src/commands/review/read-journal-ledger-native.process.test.ts",
  "src/core/policy-native.process.test.ts",
  "src/slice-router/record-native.process.test.ts",
  "src/supervision/classify-native.process.test.ts",
  "tooling/parity/scriptc-map-iter-guard.process.test.ts",
]);
export const EXCLUSIVE_TESTS = new Set([
  "src/daemon.process.test.ts",
  // The smoke test snapshots the repository and must not overlap Python-writing tests.
  "tooling/no-python-bundle-smoke.process.test.ts",
]);

export const DEFAULT_PROCESS_WEIGHT = 4;
// Hosted CI duration estimates in seconds, keyed by engine-relative test path.
// Durations that round to zero use 0.1 s so these files contribute to shard balance.
const processWeightSeconds = JSON.parse(
  readFileSync(new URL("./test-timing/process-weights.json", import.meta.url), "utf8"),
) as Record<string, number>;
export const processWeights = new Map(Object.entries(processWeightSeconds));

function processWeight(path: string): number {
  return processWeights.get(path) ?? DEFAULT_PROCESS_WEIGHT;
}

export function fileTimeoutMs(path: string): number {
  return Math.max(180_000, Math.ceil(3_000 * processWeight(path)));
}

export function warnMissingProcessWeights(paths: readonly string[]): void {
  const missing = paths.filter((path) => !processWeights.has(path)).length;
  if (missing >= 30) {
    console.warn(
      `warning: ${missing} process files lack weights in tooling/test-timing/process-weights.json`,
    );
  }
}

export function processShard(paths: string[], shard: string | undefined): string[] {
  const format = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(shard ?? "");
  const index = Number(format?.[1]);
  const count = Number(format?.[2]);
  if (!format || index > count || count > paths.length) {
    throw new Error("--shard must be a 1-based index/count with at least one file per shard");
  }
  const buckets = Array.from({ length: count }, () => ({ paths: [] as string[], weight: 0 }));
  const weighted = paths.map((path) => ({
    path,
    weight: processWeight(path),
  }));
  // Workers start the supplied files in order, longest first.
  // The input is sorted by path; stable sorting and first-bucket ties keep the split repeatable.
  weighted.sort((a, b) => b.weight - a.weight);
  for (const { path, weight } of weighted) {
    const bucket = buckets.reduce((best, next) => (next.weight < best.weight ? next : best));
    bucket.paths.push(path);
    bucket.weight += weight;
  }
  return buckets[index - 1]?.paths ?? [];
}

function selectedProcessTests(allProcess: string[], filesFile: string | undefined): string[] {
  if (filesFile === undefined) return allProcess;
  const allowed = new Set(allProcess);
  const picked = new Set<string>();
  for (const raw of readFileSync(filesFile, "utf8").split(/\r?\n/u)) {
    const file = raw.trim();
    if (file === "") continue;
    if (!allowed.has(file)) throw new Error(`Unknown process test in ${filesFile}: ${file}`);
    picked.add(file);
  }
  if (picked.size === 0) throw new Error(`No process tests listed in ${filesFile}`);
  return [...picked].sort();
}

function validateGroupArgs(values: { group?: string; shard?: string; "files-file"?: string }) {
  if (
    values.group !== "process" &&
    (values.shard !== undefined || values["files-file"] !== undefined)
  ) {
    throw new Error("--shard and --files-file require --group process");
  }
}

const useProcessGroups = process.platform !== "win32";
const terminationGraceMs = 2_000;
const ledgerBurstTest = "src/commands/ledger/burst-128.process.test.ts";

function signalTest(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (child.pid === undefined) return false;
  if (useProcessGroups) return signalGroup(child.pid, signal);
  return child.exitCode === null && child.signalCode === null && child.kill(signal);
}

class TestFiles {
  readonly #env: NodeJS.ProcessEnv;
  readonly #active = new Map<string, ChildProcess>();
  readonly #stopped = Promise.withResolvers<void>();
  #stopping = false;

  constructor(env: NodeJS.ProcessEnv) {
    this.#env = env;
  }

  stop(code: number, reason: string): void {
    if (this.#stopping) return;
    this.#stopping = true;
    process.exitCode = code;
    console.error(`${reason}; still-running files: ${JSON.stringify([...this.#active.keys()])}`);
    void this.#terminate().then(this.#stopped.resolve, this.#stopped.reject);
  }

  async #terminate(): Promise<void> {
    // Retain group IDs even if their leaders exit before their descendants.
    const children = [...this.#active.values()];
    for (const child of children) signalTest(child, "SIGTERM");
    const deadline = performance.now() + terminationGraceMs;
    while (children.some((child) => signalTest(child, 0))) {
      const remaining = deadline - performance.now();
      if (remaining < 1) break;
      await delay(Math.min(remaining, 25));
    }
    for (const child of children) {
      if (signalTest(child, 0)) signalTest(child, "SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    }
  }

  async run(paths: string[], limit: number, logDuration: boolean): Promise<void> {
    // The burst starts 128 Node writers at once. Keep it in its selected shard and
    // drain the other workers before running it so their subprocess deadlines stay meaningful.
    const files = paths.filter((file) => file !== ledgerBurstTest).values();
    const worker = async () => {
      while (!this.#stopping) {
        const next = files.next();
        if (next.done === true) return;
        await this.#runFile(next.value, logDuration);
      }
    };
    const work = async () => {
      await Promise.all(Array.from({ length: Math.min(limit, paths.length) }, worker));
      if (!this.#stopping && paths.includes(ledgerBurstTest))
        await this.#runFile(ledgerBurstTest, logDuration);
    };
    await Promise.race([work(), this.#stopped.promise]);
    if (this.#stopping) await this.#stopped.promise;
  }

  #runFile(file: string, logDuration: boolean): Promise<void> {
    const started = performance.now();
    const child = spawn(
      process.execPath,
      [
        ...process.execArgv,
        "--test",
        // Without process groups, make the test file itself the process we can terminate.
        ...(useProcessGroups ? [] : ["--test-isolation=none"]),
        "--test-reporter=spec",
        "--",
        resolve(file),
      ],
      { detached: useProcessGroups, env: this.#env, stdio: ["ignore", "pipe", "pipe"] },
    );
    this.#active.set(file, child);
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
    const timeoutMs = fileTimeoutMs(file);
    const timer = setTimeout(
      () => this.stop(1, `test file timed out after ${timeoutMs}ms: ${file}`),
      timeoutMs,
    ).unref();
    return new Promise((complete) => {
      child.on("error", (error) => {
        console.error(`could not run ${file}: ${error.message}`);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        this.#active.delete(file);
        if (!this.#stopping) {
          if (logDuration) {
            console.log(
              `process-file-duration ${file} ${Math.round(performance.now() - started)}ms`,
            );
          }
          if (code !== 0) {
            console.error(`test file failed: ${file} (${signal ?? code ?? "spawn error"})`);
            process.exitCode ??= 1;
          }
        }
        complete();
      });
    });
  }
}

async function runTests(values: { group?: string; shard?: string; "files-file"?: string }) {
  const files = globSync("**/*.test.ts", { exclude: ["**/node_modules/**"] }).sort();
  const processTests = files.filter((file) => file.endsWith(".process.test.ts"));
  warnMissingProcessWeights(processTests);
  const exclusiveTests = processTests.filter((file) => EXCLUSIVE_TESTS.has(file));
  const nativeTests = processTests.filter((file) => NATIVE_TESTS.has(file));
  const parallelProcessTests = processTests.filter((file) => !EXCLUSIVE_TESTS.has(file));
  const unitTests = files.filter((file) => !file.endsWith(".process.test.ts"));
  const group = values.group;
  validateGroupArgs(values);
  const concurrency = testConcurrency(override);
  const processConcurrency = localWorkerCap(
    Math.min(concurrency, 4),
    override !== "" ? concurrency : undefined,
  );
  const allProcess = parallelProcessTests.filter((file) => !NATIVE_TESTS.has(file));
  const groups: [string, string[], number][] = [
    ["unit", unitTests, concurrency],
    [
      "process",
      group === "process"
        ? processShard(selectedProcessTests(allProcess, values["files-file"]), values.shard)
        : parallelProcessTests,
      processConcurrency,
    ],
    ["exclusive", exclusiveTests, 1],
    ["native", nativeTests, 1],
    [
      "references",
      referenceReaders(files.filter((file) => !EXCLUSIVE_TESTS.has(file))),
      processConcurrency,
    ],
    ["references-exclusive", referenceReaders(exclusiveTests), 1],
  ];
  const selected =
    group === undefined
      ? groups.slice(0, 3)
      : groups.filter(
          ([label]) =>
            label === group || (group === "references" && label === "references-exclusive"),
        );
  if (selected.length === 0 || (group !== undefined && selected[0]?.[1].length === 0)) {
    throw new Error(`No tests selected for --group ${group}`);
  }
  const scratch = mkdtempSync(join(scratchRoot(), "ao-engine-"));
  const env = {
    ...process.env,
    // A harness may export its own engine choice; a test names the engine it needs.
    AO_ENGINE: undefined,
    AO_NATIVE: undefined,
    NODE_TEST_CONTEXT: undefined,
    AO_OFFLINE: "1",
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
    AO_TEST_TMPDIR: scratch,
  };
  const tests = new TestFiles(env);
  const interrupt = (signal: NodeJS.Signals) => tests.stop(signal === "SIGINT" ? 130 : 143, signal);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    for (const [label, paths, limit] of selected) {
      if (paths.length === 0) continue;
      console.log(`Running ${label} tests (${paths.length} files, concurrency ${limit})`);
      const started = Date.now();
      const logDuration = label === "process" && group === "process";
      await tests.run(paths, limit, logDuration);
      if (logDuration && Date.now() - started >= 420_000) {
        console.warn(
          "warning: process shard exceeded 420s; refresh tooling/test-timing/process-weights.json using: gh run view <run-id> --log | rg process-file-duration",
        );
      }
      if (process.exitCode !== undefined) break;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

const local = (process.env.CI ?? "") === "";
const override = process.env.AO_ENGINE_TEST_CONCURRENCY ?? "";

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      group: { type: "string" },
      shard: { type: "string" },
      "files-file": { type: "string" },
      lint: { type: "boolean" },
    },
  });
  if (values.lint === true || override === "") lowerPriorityLocally();
  if (values.lint === true) {
    const result = spawnSync(
      "oxlint",
      ["--deny-warnings", ...(local ? ["--threads=4"] : []), "."],
      {
        stdio: "inherit",
        shell: process.platform === "win32",
      },
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } else await runTests(values);
}
