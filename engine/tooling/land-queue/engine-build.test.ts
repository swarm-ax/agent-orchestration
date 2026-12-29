import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { COMPILE_STEPS, observeJobs } from "./actions.ts";
import { classifyFailure } from "./classify.ts";
import { GREEN, job } from "./coordinator-harness.process.test.ts";
import { parseCommand } from "./coordinator.ts";

const ROOT = join(import.meta.dirname, "../../..");
const HASH = "a".repeat(64);
const DIGEST = "d".repeat(64);
const BUILT = { sourceHash: HASH, artifact: "4711", digest: DIGEST };

void test("engine-build blocks nothing when skipped and is judged when it runs", () => {
  const required = {
    validate: "success",
    "typescript-unit": "success",
    typescript: "success",
    "native-engine": "success",
  } as const;
  const judge = (
    results: Parameters<typeof observeJobs>[0],
    jobs: Parameters<typeof observeJobs>[1],
  ) =>
    classifyFailure({
      steps: observeJobs(results, jobs),
      batchSize: 2,
      infraRetries: 0,
      nowMs: 0,
    }).action;
  assert.equal(judge({ ...required, "engine-build": "skipped" }, []), "pass");
  assert.equal(judge({ ...required, "engine-build": "success" }, []), "pass");
  const leg = (step: string) =>
    job({
      name: "engine-build / build (darwin-arm64)",
      steps: [{ name: step, conclusion: "failure" }],
    });
  const failed = { ...required, "engine-build": "failure" } as const;
  for (const step of COMPILE_STEPS) assert.equal(judge(failed, [leg(step)]), "bisect", step);
  assert.equal(judge(failed, [leg("Run bash scripts/worktree-setup.sh")]), "retry-failed-jobs");
  for (const step of ["Install the cross-build tools", "Collect the files of the three legs"])
    assert.equal(judge(failed, [leg(step)]), "retry-failed-jobs", step);
});

void test("the finalize command takes the engine only when publication is on", () => {
  const base = ["finalize", "--mode=live", `--candidate-sha=${"b".repeat(40)}`];
  const suites = Object.entries(GREEN).map(([name, result]) => `--${name}=${result}`);
  const parse = (...flags: string[]) =>
    parseCommand([...base, ...suites, ...flags], 9, "1", "live");
  const built = [
    `--source-hash=${HASH}`,
    "--prebuilt-artifact=4711",
    `--prebuilt-digest=${DIGEST}`,
  ];
  assert.equal(parse("--engine-publish=false", ...built).engine, undefined);
  assert.deepEqual(parse("--engine-publish=true", ...built).engine, BUILT);
  assert.equal(parse("--engine-build=failure").results["engine-build"], "failure");
  assert.equal("engine-build" in parse("--engine-build=").results, false);
});

void test("the compile steps that blame a pull request exist in engine-build.yml", () => {
  const build = readFileSync(join(ROOT, ".github/workflows/engine-build.yml"), "utf8");
  for (const step of COMPILE_STEPS) assert.ok(build.includes(`name: ${step}\n`), step);
});
