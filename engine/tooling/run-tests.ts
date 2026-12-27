import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { parseArgs } from "node:util";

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
    weight: processWeights.get(path) ?? DEFAULT_PROCESS_WEIGHT,
  }));
  // Keep this order in each bucket: node:test starts the supplied files in order, longest first.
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

async function runTests(values: { group?: string; shard?: string; "files-file"?: string }) {
  const files = globSync("**/*.test.ts", { exclude: ["**/node_modules/**"] }).sort();
  const processTests = files.filter((file) => file.endsWith(".process.test.ts"));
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
    AO_OFFLINE: "1",
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
    AO_TEST_TMPDIR: scratch,
  };
  const controller = new AbortController();
  function interrupt(signal: NodeJS.Signals) {
    process.exitCode = signal === "SIGINT" ? 130 : 143;
    controller.abort();
  }

  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    for (const [label, paths, limit] of selected) {
      if (controller.signal.aborted) break;
      if (paths.length === 0) continue;
      console.log(`Running ${label} tests (${paths.length} files, concurrency ${limit})`);
      const started = Date.now();
      const tests = run({ files: paths, concurrency: limit, signal: controller.signal, env });
      if (label === "process" && group === "process") {
        tests.on("test:summary", (summary) => {
          if (typeof summary.file === "string") {
            console.log(
              `process-file-duration ${relative(process.cwd(), summary.file)} ${Math.round(summary.duration_ms)}ms`,
            );
          }
        });
      }
      tests.on("test:fail", () => {
        process.exitCode ??= 1;
      });
      const report = tests.compose(spec);
      report.pipe(process.stdout, { end: false });
      await finished(report);
      if (label === "process" && group === "process" && Date.now() - started >= 420_000) {
        console.warn(
          "warning: process shard exceeded 420s; refresh processWeights in engine/tooling/run-tests.ts using: gh run view <run-id> --log | rg process-file-duration",
        );
      }
      if (process.exitCode !== undefined) break;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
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
