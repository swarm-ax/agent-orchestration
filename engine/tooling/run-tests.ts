import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { parseArgs } from "node:util";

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
  const relative = membership?.slice(3) ?? "/";
  let directory = resolve(root, "." + relative);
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

function testConcurrency(override: string | undefined): number {
  if (override === undefined || override === "") return quotaConcurrency(availableParallelism());
  const count = Number(override);
  if (!/^\d+$/u.test(override) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error("AO_ENGINE_TEST_CONCURRENCY must be a positive integer");
  }
  return count;
}

const NATIVE_TESTS = new Set([
  "src/commands/board/tick-runs-native.process.test.ts",
  "src/commands/review/read-journal-ledger-native.process.test.ts",
  "src/core/policy-native.process.test.ts",
  "src/supervision/classify-native.process.test.ts",
]);
const EXCLUSIVE_TEST = "src/daemon.process.test.ts";

// Slow files from CI's test report, in seconds. Give new files the same default weight.
const processWeights = new Map([
  ["src/review-pack/hermetic-git-exec.process.test.ts", 47],
  ["src/cli.process.test.ts", 41],
  ["src/supervision/fleet-parity.process.test.ts", 38],
  ["src/supervision/supervisor-parity.process.test.ts", 18],
  ["src/commands/ledger/burst-128.process.test.ts", 17],
  ["src/review-pack/hermetic-git.process.test.ts", 17],
  ["src/ctx-cli.process.test.ts", 14],
  ["src/brief.process.test.ts", 8],
  ["src/supervision/parity.process.test.ts", 8],
]);

function processShard(paths: string[], shard: string | undefined): string[] {
  const format = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(shard ?? "");
  const index = Number(format?.[1]);
  const count = Number(format?.[2]);
  if (!format || index > count || count > paths.length) {
    throw new Error("--shard must be a 1-based index/count with at least one file per shard");
  }
  const buckets = Array.from({ length: count }, () => ({ paths: [] as string[], weight: 0 }));
  const weighted = paths.map((path) => ({ path, weight: processWeights.get(path) ?? 4 }));
  // The input is sorted by path. A stable sort and first-bucket tie break keep the split repeatable.
  weighted.sort((a, b) => b.weight - a.weight);
  for (const { path, weight } of weighted) {
    const bucket = buckets.reduce((best, next) => (next.weight < best.weight ? next : best));
    bucket.paths.push(path);
    bucket.weight += weight;
  }
  return buckets[index - 1]?.paths ?? [];
}

const files = globSync("**/*.test.ts", { exclude: ["**/node_modules/**"] }).sort();
const processTests = files.filter((file) => file.endsWith(".process.test.ts"));
const exclusiveTests = processTests.filter((file) => file === EXCLUSIVE_TEST);
const nativeTests = processTests.filter((file) => NATIVE_TESTS.has(file));
const parallelProcessTests = processTests.filter((file) => file !== EXCLUSIVE_TEST);
const unitTests = files.filter((file) => !file.endsWith(".process.test.ts"));
const { values } = parseArgs({ options: { group: { type: "string" }, shard: { type: "string" } } });
const group = values.group;
if (group !== "process" && values.shard !== undefined) {
  throw new Error("--shard requires --group process");
}
const override = process.env.AO_ENGINE_TEST_CONCURRENCY;
const concurrency = testConcurrency(override);
const processConcurrency =
  override !== undefined && override !== "" ? concurrency : Math.min(concurrency, 4);
const groups: [string, string[], number][] = [
  ["unit", unitTests, concurrency],
  [
    "process",
    group === "process"
      ? processShard(
          parallelProcessTests.filter((file) => !NATIVE_TESTS.has(file)),
          values.shard,
        )
      : parallelProcessTests,
    processConcurrency,
  ],
  ["exclusive", exclusiveTests, 1],
  ["native", nativeTests, 1],
  ["references", referenceReaders(files), processConcurrency],
];
const selected =
  group === undefined ? groups.slice(0, 3) : groups.filter(([label]) => label === group);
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
    const tests = run({ files: paths, concurrency: limit, signal: controller.signal, env });
    tests.on("test:fail", () => {
      process.exitCode ??= 1;
    });
    const report = tests.compose(spec);
    report.pipe(process.stdout, { end: false });
    await finished(report);
    if (process.exitCode !== undefined) break;
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
