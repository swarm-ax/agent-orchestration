import { spawnSync } from "node:child_process";
import { globSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { parseArgs } from "node:util";

import {
  availableParallelism,
  localWorkerCap,
  lowerPriorityLocally,
  withVerifySlot,
} from "./local-priority.ts";
import { referenceReaders } from "./reference-readers.ts";
import { withScratchDir } from "./scratch-dir.ts";

const ENGINE_TEST_SCRATCH_BYTES = 64 * 2 ** 20;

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
    return localWorkerCap(quotaConcurrency(availableParallelism()));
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

type RunValues = {
  group?: string;
  shard?: string;
  "files-file"?: string;
  pattern?: string;
  "fail-fast"?: boolean;
};

function compilePattern(pattern: string | undefined): RegExp[] | undefined {
  if (pattern === undefined) return undefined;
  if (pattern === "") throw new Error("--pattern must be a non-empty regular expression");
  try {
    return [new RegExp(pattern, "u")];
  } catch (error) {
    throw new Error(`Invalid --pattern regex: ${pattern}`, { cause: error });
  }
}

function resolvePositionalFiles(positionals: readonly string[]): string[] {
  const cwd = process.cwd();
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const raw of positionals) {
    const full = resolve(raw);
    let isFile = false;
    try {
      isFile = statSync(full).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) throw new Error(`Unknown test file: ${raw}`);
    if (!full.endsWith(".test.ts")) {
      throw new Error(`Positional test file must end with .test.ts: ${raw}`);
    }
    const rel = relative(cwd, full);
    const key = rel !== "" && !rel.startsWith("..") ? rel.replaceAll("\\", "/") : full;
    if (!seen.has(key)) {
      seen.add(key);
      resolved.push(key);
    }
  }
  return resolved;
}

function selectGroups(
  values: RunValues,
  positionals: readonly string[],
  concurrency: number,
  processConcurrency: number,
): [string, string[], number][] {
  if (positionals.length > 0) {
    if (
      values.group !== undefined ||
      values.shard !== undefined ||
      values["files-file"] !== undefined
    ) {
      throw new Error(
        "Positional test files cannot be combined with --group, --shard, or --files-file",
      );
    }
    const chosen = resolvePositionalFiles(positionals);
    const exclusive = chosen.filter((file) => EXCLUSIVE_TESTS.has(file));
    const proc = chosen.filter(
      (file) => file.endsWith(".process.test.ts") && !EXCLUSIVE_TESTS.has(file),
    );
    const unit = chosen.filter((file) => !file.endsWith(".process.test.ts"));
    return (
      [
        ["unit", unit, concurrency],
        ["process", proc, processConcurrency],
        ["exclusive", exclusive, 1],
      ] as [string, string[], number][]
    ).filter(([, paths]) => paths.length > 0);
  }
  const files = globSync("**/*.test.ts", { exclude: ["**/node_modules/**"] }).sort();
  const processTests = files.filter((file) => file.endsWith(".process.test.ts"));
  const exclusiveTests = processTests.filter((file) => EXCLUSIVE_TESTS.has(file));
  const nativeTests = processTests.filter((file) => NATIVE_TESTS.has(file));
  const parallelProcessTests = processTests.filter((file) => !EXCLUSIVE_TESTS.has(file));
  const unitTests = files.filter((file) => !file.endsWith(".process.test.ts"));
  const group = values.group;
  validateGroupArgs(values);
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
  return selected;
}

async function runTests(values: RunValues, positionals: readonly string[]) {
  const testNamePatterns = compilePattern(values.pattern);
  const concurrency = testConcurrency(override);
  const processConcurrency = localWorkerCap(
    Math.min(concurrency, 4),
    override !== "" ? concurrency : undefined,
  );
  const selected = selectGroups(values, positionals, concurrency, processConcurrency);
  const group = values.group;
  await withVerifySlot("verify", () =>
    withScratchDir("ao-engine-", ENGINE_TEST_SCRATCH_BYTES, async (scratch) => {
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
        AO_SCRATCH_MANAGED_DIR: scratch,
      };
      const controller = new AbortController();
      function interrupt(signal: NodeJS.Signals) {
        process.exitCode = signal === "SIGINT" ? 130 : 143;
        controller.abort();
      }
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", interrupt);
      let executedTests = 0;
      try {
        for (const [label, paths, limit] of selected) {
          if (controller.signal.aborted) break;
          if (paths.length === 0) continue;
          console.log(`Running ${label} tests (${paths.length} files, concurrency ${limit})`);
          const started = Date.now();
          const runBatch = async (batch: readonly string[], batchLimit: number) => {
            const tests = run({
              files: [...batch],
              concurrency: batchLimit,
              signal: controller.signal,
              env,
              ...(testNamePatterns !== undefined ? { testNamePatterns } : {}),
            });
            tests.on("test:summary", (summary) => {
              if (typeof summary.file === "string") {
                executedTests += summary.counts.passed + summary.counts.failed;
                if (label === "process" && group === "process") {
                  console.log(
                    `process-file-duration ${relative(process.cwd(), summary.file)} ${Math.round(summary.duration_ms)}ms`,
                  );
                }
              }
            });
            tests.on("test:fail", () => {
              process.exitCode ??= 1;
              if (values["fail-fast"] === true && !controller.signal.aborted) controller.abort();
            });
            const report = tests.compose(spec);
            report.on("data", (chunk: string | Uint8Array) => {
              process.stdout.write(chunk);
            });
            await finished(report);
          };
          if (values["fail-fast"] === true && paths.length > 1 && limit > 1) {
            let next = 0;
            await Promise.all(
              Array.from({ length: Math.min(limit, paths.length) }, async () => {
                while (!controller.signal.aborted && next < paths.length) {
                  const file = paths[next++];
                  if (file !== undefined) await runBatch([file], 1);
                }
              }),
            );
          } else {
            await runBatch(paths, limit);
          }
          if (label === "process" && group === "process" && Date.now() - started >= 420_000) {
            console.warn(
              "warning: process shard exceeded 420s; refresh processWeights in engine/tooling/run-tests.ts using: gh run view <run-id> --log | rg process-file-duration",
            );
          }
          if (process.exitCode !== undefined) break;
        }
        if (
          values.pattern !== undefined &&
          !controller.signal.aborted &&
          process.exitCode === undefined &&
          executedTests === 0
        ) {
          console.error(`No tests matched --pattern ${JSON.stringify(values.pattern)}`);
          process.exitCode = 1;
        }
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
      }
    }),
  );
}

const local = (process.env.CI ?? "") === "";
const override = process.env.AO_ENGINE_TEST_CONCURRENCY ?? "";

if (import.meta.main) {
  const raw = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: raw[0] === "--" ? raw.slice(1) : raw,
    allowPositionals: true,
    options: {
      group: { type: "string" },
      shard: { type: "string" },
      "files-file": { type: "string" },
      pattern: { type: "string" },
      "fail-fast": { type: "boolean" },
      lint: { type: "boolean" },
    },
  });
  if (values.lint === true) {
    if (
      positionals.length > 0 ||
      values.group !== undefined ||
      values.shard !== undefined ||
      values["files-file"] !== undefined ||
      values.pattern !== undefined ||
      values["fail-fast"] === true
    ) {
      throw new Error("--lint cannot be combined with test selection options");
    }
    lowerPriorityLocally();
    await withVerifySlot("verify", () => {
      const result = spawnSync(
        "oxlint",
        ["--deny-warnings", ...(local ? ["--threads=2"] : []), "."],
        {
          stdio: "inherit",
          shell: process.platform === "win32",
        },
      );
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    });
  } else {
    if (override === "") lowerPriorityLocally();
    await runTests(values, positionals);
  }
}
