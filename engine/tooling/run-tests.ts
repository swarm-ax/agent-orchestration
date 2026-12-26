import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, getPriority, setPriority } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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
]);
export const EXCLUSIVE_TESTS = new Set([
  "src/daemon.process.test.ts",
  // The smoke test snapshots the repository and must not overlap Python-writing tests.
  "tooling/no-python-bundle-smoke.process.test.ts",
]);

// Approximate hosted CI test durations in seconds; unmeasured files default to 4.
export const DEFAULT_PROCESS_WEIGHT = 4;
export const processWeights = new Map([
  ["src/brief.process.test.ts", 18.9],
  ["src/cli.process.test.ts", 137.6],
  ["src/commands-dispatch/blank-path.process.test.ts", 43.7],
  ["src/commands-dispatch/final-review-concurrency.process.test.ts", 7.4],
  ["src/commands-dispatch/verdict-final.process.test.ts", 13.4],
  ["src/commands-dispatch/verdict-noncanonical.process.test.ts", 26.9],
  ["src/commands-ledger/handback-report.process.test.ts", 9.2],
  ["src/commands-ledger/history-context.process.test.ts", 8.0],
  ["src/commands-ledger/report.process.test.ts", 5.8],
  ["src/commands-routing/select-concurrency.process.test.ts", 6.5],
  ["src/commands-routing/select-differential.process.test.ts", 17.0],
  ["src/commands-routing/select-discovery.process.test.ts", 68.6],
  ["src/commands-routing/select-ledger-cache.process.test.ts", 5.4],
  ["src/commands-routing/select-race.process.test.ts", 112.0],
  ["src/commands/assets/exhaust-real-host.process.test.ts", 9.0],
  ["src/commands/assets/failure-config.process.test.ts", 9.5],
  ["src/commands/assets/followups.process.test.ts", 5.4],
  ["src/commands/assets/status.process.test.ts", 6.4],
  ["src/commands/board/tick-stalled-claims.process.test.ts", 8.9],
  ["src/commands/board/worktree-summary-edges.process.test.ts", 15.4],
  ["src/commands/landing/forge/base-git.process.test.ts", 19.3],
  ["src/commands/landing/forge/finish.process.test.ts", 24.0],
  ["src/commands/landing/forge/forge-message.process.test.ts", 56.1],
  ["src/commands/landing/forge/merged-lineage.process.test.ts", 7.8],
  ["src/commands/landing/forge/merged-result.process.test.ts", 106.7],
  ["src/commands/landing/forge/mutation-defers.process.test.ts", 8.0],
  ["src/commands/landing/forge/once.process.test.ts", 11.0],
  ["src/commands/landing/forge/queue-receipt.process.test.ts", 21.5],
  ["src/commands/landing/forge/queue-status.process.test.ts", 11.1],
  ["src/commands/landing/forge/remotes.process.test.ts", 32.8],
  ["src/commands/landing/forge/worktree-advice.process.test.ts", 93.4],
  ["src/commands/landing/node-facts-reviews-r1.process.test.ts", 7.1],
  ["src/commands/landing/node-facts-reviews.process.test.ts", 15.2],
  ["src/commands/ledger/burst-128.process.test.ts", 49.0],
  ["src/commands/ledger/fresh-host.process.test.ts", 5.6],
  ["src/commands/ledger/gate-state.process.test.ts", 22.6],
  ["src/commands/ledger/released-blank-paths.process.test.ts", 17.7],
  ["src/commands/ops/check-local.process.test.ts", 111.5],
  ["src/commands/ops/check-notes.process.test.ts", 103.3],
  ["src/commands/ops/check-prefs.process.test.ts", 76.2],
  ["src/commands/ops/check-providers.process.test.ts", 6.6],
  ["src/commands/ops/check-yaml.process.test.ts", 12.0],
  ["src/commands/ops/discover.process.test.ts", 5.8],
  ["src/commands/ops/mutation-mixed.process.test.ts", 10.1],
  ["src/commands/review/after-python-e2e.process.test.ts", 8.6],
  ["src/commands/review/cap-flow.process.test.ts", 5.6],
  ["src/commands/review/follow-round-e2e.process.test.ts", 23.1],
  ["src/commands/review/independence-e2e.process.test.ts", 17.2],
  ["src/commands/review/ledger-read.process.test.ts", 8.5],
  ["src/commands/review/new-round.process.test.ts", 10.2],
  ["src/commands/review/node-cap-diff.process.test.ts", 66.5],
  ["src/commands/review/node-cap-part1.process.test.ts", 66.5],
  ["src/commands/review/node-cap-part2.process.test.ts", 66.5],
  ["src/commands/review/node-cap-part3.process.test.ts", 66.5],
  ["src/commands/review/node-round-diff.process.test.ts", 323.1],
  ["src/commands/review/node-round-ports.process.test.ts", 31.3],
  ["src/commands/review/p10a-r1-findings.process.test.ts", 124.4],
  ["src/commands/review/record-review.process.test.ts", 5.5],
  ["src/commands/review/review-identity.process.test.ts", 7.7],
  ["src/commands/review/review-writer-storage.process.test.ts", 16.6],
  ["src/commands/review/round-lineage-e2e.process.test.ts", 15.3],
  ["src/commands/review/round-options.process.test.ts", 8.2],
  ["src/commands/review/round-range-e2e.process.test.ts", 15.3],
  ["src/commands/review/scope-cli.process.test.ts", 111.7],
  ["src/commands/review/selection-round-e2e.process.test.ts", 11.8],
  ["src/commands/review/turn.process.test.ts", 16.2],
  ["src/commands/shared/namespace.process.test.ts", 6.1],
  ["src/ctx-cli-plan-pauses.process.test.ts", 12.9],
  ["src/ctx-cli.process.test.ts", 36.8],
  ["src/daemon-checkout.process.test.ts", 18.5],
  ["src/daemon-cwd.process.test.ts", 10.4],
  ["src/daemon-events.process.test.ts", 14.4],
  ["src/daemon-group.process.test.ts", 11.1],
  ["src/daemon-http.process.test.ts", 27.6],
  ["src/daemon-lanes.process.test.ts", 14.7],
  ["src/daemon-parity.process.test.ts", 5.8],
  ["src/fleet/reconcile.process.test.ts", 19.9],
  ["src/host/discovery-c6.process.test.ts", 37.8],
  ["src/host/discovery-capture.process.test.ts", 8.4],
  ["src/host/discovery-check.process.test.ts", 42.6],
  ["src/host/discovery-explicit-available.process.test.ts", 49.3],
  ["src/installer/cli.process.test.ts", 14.6],
  ["src/installer/installer.process.test.ts", 6.6],
  ["src/lifecycle-hook-cli.process.test.ts", 6.3],
  ["src/lifecycle-install.process.test.ts", 11.7],
  ["src/mcp/entry.process.test.ts", 6.1],
  ["src/mcp/listen.process.test.ts", 6.5],
  ["src/mcp/load.process.test.ts", 7.5],
  ["src/outcomes/calibrated-order.process.test.ts", 82.6],
  ["src/outcomes/fit.process.test.ts", 8.5],
  ["src/outcomes/followups.process.test.ts", 8.7],
  ["src/outcomes/selection-fit.process.test.ts", 6.9],
  ["src/pipe/templates.process.test.ts", 16.4],
  ["src/plan-catalog/lock.process.test.ts", 10.3],
  ["src/plan-catalog/parity-stress.process.test.ts", 12.4],
  ["src/replay/entry.process.test.ts", 8.1],
  ["src/review-pack/carry.process.test.ts", 16.5],
  ["src/review-pack/generated-globs.process.test.ts", 12.9],
  ["src/review-pack/git-attributes.process.test.ts", 12.2],
  ["src/review-pack/hermetic-git-exec.process.test.ts", 58.2],
  ["src/review-pack/hermetic-git.process.test.ts", 76.6],
  ["src/review-pack/lineage-section.process.test.ts", 13.9],
  ["src/review-pack/lineage-split.process.test.ts", 6.8],
  ["src/review-pack/lineage-state-db.process.test.ts", 35.5],
  ["src/reviewer-selection/quota.process.test.ts", 14.6],
  ["src/reviewer-selection/usable.process.test.ts", 38.1],
  ["src/slice-router/bridge-discovery-assets.process.test.ts", 68.6],
  ["src/slice-router/bridge-discovery-r1.process.test.ts", 143.1],
  ["src/slice-router/bridge-discovery-r2.process.test.ts", 94.1],
  ["src/slice-router/bridge-discovery-x13.process.test.ts", 30.0],
  ["src/slice-router/bridge-discovery.process.test.ts", 7.1],
  ["src/slice-router/record.process.test.ts", 7.6],
  ["src/slice-router/review-round-activation.process.test.ts", 5.8],
  ["src/slice-router/shadow.process.test.ts", 37.9],
  ["src/slice-router/wire.process.test.ts", 51.6],
  ["src/slice-router/write-guard-native.process.test.ts", 18.7],
  ["src/slice-router/write-guard.process.test.ts", 33.4],
  ["src/supervision/cli.process.test.ts", 13.7],
  ["src/supervision/fleet-parity.process.test.ts", 62.3],
  ["src/supervision/parity.process.test.ts", 6.9],
  ["src/supervision/supervisor-parity.process.test.ts", 69.0],
  ["src/tools-cli-reviewers.process.test.ts", 9.7],
  ["tooling/engine-marker.process.test.ts", 6.4],
  ["tooling/evals/adapter.process.test.ts", 7.4],
  ["tooling/guard/hook-native.process.test.ts", 6.0],
  ["tooling/native-build.process.test.ts", 5.0],
  ["tooling/parity/must-native.process.test.ts", 8.6],
  ["tooling/parity/twin/copies.process.test.ts", 12.1],
  ["tooling/parity/twin/engine-call.process.test.ts", 70.5],
  ["tooling/parity/twin/replay.process.test.ts", 36.7],
  ["tooling/parity/twin/twin.process.test.ts", 21.2],
  ["tooling/release/back.process.test.ts", 27.6],
  ["tooling/release/changelog.process.test.ts", 5.3],
  ["tooling/release/cli.process.test.ts", 5.0],
  ["tooling/release/publish.process.test.ts", 22.8],
  ["tooling/release/request.process.test.ts", 20.1],
  ["tooling/shadow-counts.process.test.ts", 8.3],
]);

export function processShard(paths: string[], shard: string | undefined): string[] {
  const format = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(shard ?? "");
  const index = Number(format?.[1]);
  const count = Number(format?.[2]);
  if (!format || index > count || count > paths.length) {
    throw new Error("--shard must be a 1-based index/count with at least one file per shard");
  }
  const buckets = Array.from({ length: count }, () => ({ paths: [] as string[], weight: 0 }));
  const weighted = paths.map((path) => ({ path, weight: processWeights.get(path) ?? 4 }));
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
  const processConcurrency = override !== "" ? concurrency : Math.min(concurrency, local ? 2 : 4);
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
  if (local && (values.lint === true || override === "")) {
    try {
      setPriority(0, Math.max(10, getPriority()));
    } catch {
      // Priority changes may be unavailable in the host environment.
    }
  }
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
