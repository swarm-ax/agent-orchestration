import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  availableParallelism,
  localWorkerCap,
  lowerPriorityLocally,
  withVerifySlot,
} from "./local-priority.ts";
import { referenceReaders } from "./reference-readers.ts";
import {
  normalizeEnginePath,
  reportFocusedSummaries,
  TestFiles,
  validateFocusedArgs,
} from "./run-test-files.ts";
import { withScratchDir } from "./scratch-dir.ts";
import {
  recoverTestFiles,
  startTestRecovery,
  unrecoverableReason,
  type FileResult,
} from "./test-recovery.ts";
import { loadProcessWeights, readObservedProcessWeights } from "./test-timing/process-weights.ts";

const ENGINE_TEST_SCRATCH_BYTES = 256 * 2 ** 20;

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

function testConcurrency(setting: string, isLocal = local): number {
  if (setting === "") {
    const quota = quotaConcurrency(availableParallelism());
    return isLocal ? Math.min(quota, 4) : quota;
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
  "src/commands/review/manifest-native.process.test.ts",
  "src/commands/review/read-journal-host-native.process.test.ts",
  "src/commands/review/read-journal-ledger-native.process.test.ts",
  "src/core/policy-native.process.test.ts",
  "src/slice-router/record-native.process.test.ts",
  "src/supervision/classify-native.process.test.ts",
  "tooling/parity/scriptc-map-iter-guard.process.test.ts",
  "tooling/parity/stdin-flow-native.process.test.ts",
]);
export const EXCLUSIVE_TESTS = new Set([
  "src/daemon.process.test.ts",
  "src/commands/ledger/burst-128.process.test.ts",
  "src/mcp/load.process.test.ts",
  // The smoke test snapshots the repository and must not overlap Python-writing tests.
  "tooling/no-python-bundle-smoke.process.test.ts",
]);

export const DEFAULT_PROCESS_WEIGHT = 4;
const DEFAULT_UNIT_WEIGHT = 1;
// Hosted CI duration estimates in seconds, keyed by engine-relative test path.
// Durations that round to zero use 0.1 s so these files contribute to shard balance.
let loadedProcessWeights: Map<string, number> | undefined;
function getProcessWeights(): Map<string, number> {
  loadedProcessWeights ??= loadProcessWeights(undefined, {
    isAllowedKey: isShardedProcessTest,
  }).weights;
  return loadedProcessWeights;
}
export const processWeights: Map<string, number> = new Proxy(new Map<string, number>(), {
  get(_target, prop) {
    const map = getProcessWeights();
    const value: unknown = Reflect.get(map, prop, map);
    if (typeof value === "function") {
      return (...args: unknown[]) =>
        Reflect.apply(value as (...inner: unknown[]) => unknown, map, args);
    }
    return value;
  },
});

let observedProcessWeights: ReadonlyMap<string, number> | undefined;
function observedWeight(file: string): number | undefined {
  observedProcessWeights ??= readObservedProcessWeights();
  return observedProcessWeights.get(file);
}

function processWeight(path: string): number {
  const file = normalizeEnginePath(path);
  return observedWeight(file) ?? processWeights.get(file) ?? DEFAULT_PROCESS_WEIGHT;
}

function shardWeight(path: string): number {
  const file = normalizeEnginePath(path);
  return file.endsWith(".process.test.ts") ? processWeight(path) : DEFAULT_UNIT_WEIGHT;
}

export function fileTimeoutMs(path: string): number {
  const file = normalizeEnginePath(path);
  const weight = Math.max(observedWeight(file) ?? 0, processWeights.get(file) ?? 0);
  return Math.max(180_000, Math.ceil(3_000 * weight));
}

export function warnMissingProcessWeights(paths: readonly string[]): void {
  const missing = paths.filter(
    (path) => observedWeight(path) === undefined && !processWeights.has(path),
  ).length;
  if (missing >= 30) {
    console.warn(
      `warning: ${missing} process files lack weights in tooling/test-timing/process-weights.json`,
    );
  }
}

function parseShardSpec(shard: string | undefined): { index: number; count: number } {
  const format = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(shard ?? "");
  const index = Number(format?.[1]);
  const count = Number(format?.[2]);
  if (!format || index > count) {
    throw new Error("--shard must be a 1-based index/count with at least one file per shard");
  }
  return { index, count };
}

function shardExclusive(paths: readonly string[], shard: string | undefined): string[] {
  if (shard === undefined) return [...paths];
  const { index, count } = parseShardSpec(shard);
  return paths.filter((_, fileIndex) => fileIndex % count === index - 1);
}

export function processShard(paths: string[], shard: string | undefined): string[] {
  const { index, count } = parseShardSpec(shard);
  if (count > paths.length) {
    throw new Error("--shard must be a 1-based index/count with at least one file per shard");
  }
  const buckets = Array.from({ length: count }, () => ({ paths: [] as string[], weight: 0 }));
  const weighted = paths.map((path) => ({
    path,
    weight: shardWeight(path),
  }));
  // Workers start the supplied files in order, longest first.
  // The input is sorted by path; stable sorting and first-bucket ties keep the split repeatable.
  weighted.sort((a, b) => b.weight - a.weight);
  for (const { path, weight } of weighted) {
    const bucket = buckets.reduce((best, next) =>
      next.weight < best.weight ||
      (next.weight === best.weight && next.paths.length < best.paths.length)
        ? next
        : best,
    );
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

function validateGroupArgs(values: GroupArgs) {
  if (values.shard !== undefined && values.group !== "process" && values.group !== "references") {
    throw new Error("--shard requires --group process or --group references");
  }
  if (values["files-file"] !== undefined && values.group !== "process") {
    throw new Error("--files-file requires --group process");
  }
}

type GroupArgs = { group?: string; shard?: string; "files-file"?: string };

export function isExclusiveTest(file: string): boolean {
  return EXCLUSIVE_TESTS.has(file) || file.endsWith(".perf.test.ts");
}

export function isShardedProcessTest(file: string): boolean {
  return file.endsWith(".process.test.ts") && !isExclusiveTest(file) && !NATIVE_TESTS.has(file);
}

export function selectTestGroups(
  values: GroupArgs,
  cwd = process.cwd(),
): [string, string[], number][] {
  const files = globSync("**/*.test.ts", { cwd, exclude: ["**/node_modules/**"] }).sort();
  const exclusiveTests = files.filter(isExclusiveTest);
  const nativeTests = files.filter((file) => NATIVE_TESTS.has(file));
  const allProcess = files.filter(isShardedProcessTest);
  warnMissingProcessWeights(allProcess);
  const parallelProcessTests = files.filter(
    (file) => file.endsWith(".process.test.ts") && !isExclusiveTest(file),
  );
  const unitTests = files.filter(
    (file) => !file.endsWith(".process.test.ts") && !isExclusiveTest(file),
  );
  const group = values.group;
  validateGroupArgs(values);
  const concurrency = testConcurrency(override);
  const processConcurrency = localWorkerCap(
    Math.min(concurrency, 4),
    override !== "" ? concurrency : undefined,
  );
  const readSource = (file: string) => readText(join(cwd, file));
  const parallelReferences = referenceReaders(
    files.filter((file) => !isExclusiveTest(file) && !NATIVE_TESTS.has(file)),
    readSource,
  );
  const exclusiveReferences = referenceReaders(exclusiveTests, readSource);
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
    ["native", nativeTests, processConcurrency],
    [
      "references",
      group === "references" && values.shard !== undefined
        ? processShard(parallelReferences, values.shard)
        : parallelReferences,
      processConcurrency,
    ],
    [
      "references-exclusive",
      group === "references"
        ? shardExclusive(exclusiveReferences, values.shard)
        : exclusiveReferences,
      1,
    ],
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
  return selected;
}

function testPath(path: string | undefined): string | undefined {
  // pnpm exposes the optional evidence store CLI with the engine's test dependencies.
  const engineBin = resolve(import.meta.dirname, "../node_modules/.bin");
  return path
    ?.split(delimiter)
    .filter((entry) => resolve(entry) !== engineBin)
    .join(delimiter);
}

async function withTestSession(
  keepEngineBin: boolean,
  work: (tests: TestFiles) => Promise<void>,
): Promise<void> {
  await withVerifySlot("verify", () =>
    withScratchDir("ao-engine-", ENGINE_TEST_SCRATCH_BYTES, async (scratch) => {
      const env = {
        ...process.env,
        T3_ACP_MCP_ENDPOINT: undefined,
        T3_ACP_MCP_NODE: undefined,
        T3_ACP_MCP_CALL: undefined,
        PATH: keepEngineBin ? process.env.PATH : testPath(process.env.PATH),
        // A harness may export its own engine choice; a test names the engine it needs.
        AO_ENGINE: undefined,
        AO_NATIVE: undefined,
        NODE_TEST_CONTEXT: undefined,
        AO_OFFLINE: "1",
      };
      const tests = new TestFiles(env, scratch, fileTimeoutMs);
      const interrupt = (signal: NodeJS.Signals) =>
        tests.stop(signal === "SIGINT" ? 130 : 143, signal);
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", interrupt);
      try {
        await work(tests);
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
      }
    }),
  );
}

export function focusedConcurrency(
  files: readonly string[],
  cwd = process.cwd(),
  ci = process.env.CI,
  setting = override,
): number {
  const concurrency = testConcurrency(setting, (ci ?? "") === "");
  const normalized = files.map((file) => normalizeEnginePath(file, cwd));
  if (normalized.some(isExclusiveTest)) return 1;
  if (normalized.some((file) => file.endsWith(".process.test.ts"))) {
    return localWorkerCap(Math.min(concurrency, 4), setting !== "" ? concurrency : undefined, ci);
  }
  return concurrency;
}

async function runFocusedTests(files: string[]) {
  const limit = focusedConcurrency(files);
  await withTestSession(false, async (tests) => {
    const results = await tests.run(files, limit, false, false, true);
    if (process.exitCode === undefined) reportFocusedSummaries(files, results);
  });
}

function warnSlowShard(group: string | undefined, label: string, elapsedMs: number): void {
  if (elapsedMs < 420_000) return;
  if (label === "process" && group === "process") {
    console.warn(
      "warning: process shard exceeded 420s; refresh tooling/test-timing/process-weights.json using: gh run view <run-id> --log | rg process-file-duration",
    );
  } else if (label === "references" && group === "references") {
    console.warn(
      "warning: references shard exceeded 420s; increase the ts-references shard count in .github/workflows/typescript.yml",
    );
  }
}

async function runTests(values: GroupArgs) {
  const selected = selectTestGroups(values);
  const { group } = values;
  await withTestSession(group === "unit" || group === "native", async (tests) => {
    let sampler: ReturnType<typeof startTestRecovery> = null;
    const stopState: { unrecoverable: string | null } = { unrecoverable: null };
    const failed: FileResult[] = [];
    const stopOnUnrecoverable = (result: FileResult): string | undefined => {
      const summary = unrecoverableReason(result);
      if (summary === null) return undefined;
      stopState.unrecoverable = summary;
      return `unrecoverable test failure: ${result.file} (${summary})`;
    };
    try {
      sampler = startTestRecovery(group);
      for (const [label, paths, limit] of selected) {
        if (paths.length === 0) continue;
        console.log(`Running ${label} tests (${paths.length} files, concurrency ${limit})`);
        const started = Date.now();
        const logDuration = label === "process" && group === "process";
        const results = await tests.run(
          paths,
          limit,
          logDuration,
          sampler !== null,
          false,
          label !== "unit",
          sampler !== null ? stopOnUnrecoverable : undefined,
          label,
        );
        failed.push(...results.filter((result) => result.failed));
        warnSlowShard(group, label, Date.now() - started);
        if (process.exitCode !== undefined || (!sampler && failed.length > 0)) break;
      }
      if (stopState.unrecoverable !== null && process.exitCode === 1) {
        console.error(`test recovery: ${stopState.unrecoverable}`);
      } else if (failed.length > 0 && process.exitCode === undefined) {
        const recovered =
          sampler !== null &&
          (await recoverTestFiles(tests, failed, sampler.stop(), processWeight));
        if (!recovered) process.exitCode ??= 1;
      }
    } finally {
      sampler?.stop();
    }
  });
}

const local = (process.env.CI ?? "") === "";
const override = process.env.AO_ENGINE_TEST_CONCURRENCY ?? "";

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      group: { type: "string" },
      shard: { type: "string" },
      "files-file": { type: "string" },
      lint: { type: "boolean" },
      "print-test-path": { type: "boolean" },
    },
  });
  if (positionals.length > 0) {
    const files = validateFocusedArgs(values, positionals);
    if (override === "") lowerPriorityLocally();
    await runFocusedTests(files);
  } else if (values["print-test-path"] === true) {
    process.stdout.write(testPath(process.env.PATH) ?? "");
  } else {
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
}
