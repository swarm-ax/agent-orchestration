import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_PROCESS_WEIGHT,
  EXCLUSIVE_TESTS,
  NATIVE_TESTS,
  processShard,
  processWeights,
} from "../run-tests.ts";
import { scratchRoot } from "../scratch-root.ts";

const runner = fileURLToPath(new URL("../run-tests.ts", import.meta.url));
const engineRoot = fileURLToPath(new URL("../../", import.meta.url));

void test("the four process shards cover and balance the eligible tests", () => {
  const files = globSync("**/*.process.test.ts", {
    cwd: engineRoot,
    exclude: ["**/node_modules/**"],
  }).sort();
  const existing = new Set(files);
  const stale = [...processWeights.keys()].filter((file) => !existing.has(file));
  assert.deepEqual(stale, [], `Remove stale process weights: ${stale.join(", ")}`);
  const invalid = [...processWeights].filter(
    ([, weight]) => !Number.isFinite(weight) || weight <= 0,
  );
  assert.deepEqual(invalid, [], "Process weights must be positive finite numbers");
  // The native and exclusive groups run separately and do not need shard weights.
  const eligible = files.filter((file) => !NATIVE_TESTS.has(file) && !EXCLUSIVE_TESTS.has(file));
  const missing = eligible.filter((file) => !processWeights.has(file));
  assert.ok(
    missing.length <= eligible.length * 0.15,
    `More than 15% of process files are unweighted (${missing.length}/${eligible.length}). ` +
      "For several recent successful TypeScript merge-group runs, run " +
      "`gh run view <run-id> --log | rg '^ts-process .*process-file-duration .* [0-9]+ms$'` " +
      "and update engine/tooling/test-timing/process-weights.json with per-file medians in seconds. " +
      `Unweighted files: ${missing.join(", ")}`,
  );
  const shards = ["1/4", "2/4", "3/4", "4/4"].map((shard) => processShard(eligible, shard));
  assert.deepEqual(shards.flat().sort(), eligible);
  const counts = shards.map((shard) => shard.length);
  assert.ok(
    Math.max(...counts) - Math.min(...counts) <= 2,
    `Files per shard: ${counts.join(", ")}`,
  );

  const sums = shards.map((shardFiles) =>
    shardFiles.reduce((sum, file) => sum + (processWeights.get(file) ?? DEFAULT_PROCESS_WEIGHT), 0),
  );
  assert.ok(
    Math.max(...sums) - Math.min(...sums) <= 60,
    `Shard weights in seconds: ${sums.join(", ")}`,
  );
});

const preload = `
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...options) => {
  if (typeof path === "string" && path.endsWith("/cpu.max")) return "max 100000";
  if (typeof path === "string" && path.endsWith("memory.max")) throw new Error("hidden");
  return read(path, ...options);
};
os.availableParallelism = () => 8;
os.getPriority = () => 0;
os.setPriority = (_pid, priority) => console.log("nice", priority);
childProcess.spawnSync = (command, args) => {
  console.log(command, ...args);
  return { status: 0 };
};
syncBuiltinESMExports();
`;

void test("local test and lint defaults preserve CI commands and explicit concurrency", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  for (const file of ["sample.test.ts", "sample.process.test.ts"]) {
    writeFileSync(join(cwd, file), 'import { test } from "node:test"; test("sample", () => {});');
  }
  const run = (ci: string, override: string, ...args: string[]) =>
    execFileSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, runner, ...args],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_TEST_CONTEXT: undefined,
          AO_VERIFY_SLOT_HELD: undefined,
          AO_VERIFY_SLOT_DIR: join(cwd, "slots"),
          AO_TEST_TMPDIR: cwd,
          AO_SCRATCH_MANAGED_DIR: undefined,
          CI: ci,
          AO_ENGINE_TEST_CONCURRENCY: override,
        },
      },
    );

  const ci = run("true", "");
  assert.match(ci, /unit tests \(1 files, concurrency 8\)/u);
  assert.match(ci, /process tests \(1 files, concurrency 4\)/u);
  assert.doesNotMatch(ci, /nice 10/u);
  const local = run("", "");
  assert.match(local, /nice 10/u);
  assert.match(local, /unit tests \(1 files, concurrency 2\)/u);
  assert.match(local, /process tests \(1 files, concurrency 2\)/u);
  const override = run("", "6");
  assert.match(override, /unit tests \(1 files, concurrency 6\)/u);
  assert.match(override, /process tests \(1 files, concurrency 6\)/u);
  assert.equal(run("true", "", "--lint"), "oxlint --deny-warnings .\n");
  assert.equal(run("", "", "--lint"), "nice 10\noxlint --deny-warnings --threads=2 .\n");
});
