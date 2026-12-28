import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { runDispatchCheck } from "./entry.ts";

const oracle = resolve("../skills/agent-orchestration/scripts/orch.py");
const sel = ["--ref", "item-7", "--selection", "sel-1"];

/** Each refusal argparse raises before the command runs, byte for byte, leaving the disk alone. */
const handled = [
  [...sel, "--nope"],
  [...sel, "--g1-unrecognized"],
  ["--g1-unrecognized", ...sel, "--observed", "-"],
  [...sel, "--run-id", "abc"],
  [...sel, "--run-id=abc", "tail"],
  [...sel, "--zzz", "one", "two", "--qqq", "--zzz"],
  ["--ref", "item-7", "--expected", "p:m@low", "--nope"],
  [...sel, "--pay-per-use-approved", "--full", "--resumed", "--nope"],
  ["--ref", "item-7", "--selection"],
  ["--selection", "sel-1", "--ref"],
  [...sel, "--observed"],
  [...sel, "--role", "reviewer", "--risk", "low", "--observed", "-", "--worker-run"],
  [...sel, "--repo", "owner/name"],
  ["--harness", "t3", ...sel, "--repo", ".", "--repo-dir", ".", "--observed", "-"],
];

/** Shapes the port does not model: a second problem, a hint, an abbreviation, odd text. */
const deferred = [
  [...sel, "--nope", "--nope2", "--ref", "x"],
  [...sel, "--repo", "a", "--nope"],
  [...sel, "--repo", "a", "--worker-run"],
  [...sel, "--nope", "--worker-run"],
  [...sel, "--repo=a"],
  [...sel, "--repo"],
  [...sel, "--harnes", "t3"],
  [...sel, "--selectio"],
  [...sel, "--effrot", "low"],
  [...sel, "--role", "boss", "--nope"],
  [...sel, "--complexity", "easy", "--worker-run"],
  [...sel, "--observed", "-x"],
  [...sel, "--observed", "--worker-run", "w"],
  [...sel, "--expected", "p:m@low", "--nope"],
  ["--ref", "item-7", "--nope"],
  ["--ref", "item-7", "--expected", "p:m@low", "--selection"],
  [...sel, "stray"],
  [...sel, "-x"],
  [...sel, "--"],
  [...sel, "--Nope"],
  [...sel, "--nope=é"],
  [...sel, "--nope", "https://user@host/x"],
  [...sel, "--nope", "--help"],
  [...sel, "--idempotency-key"],
  [...sel, "--assets", " ", "--nope"],
];

void test("argparse refusals of dispatch-check match Python and write nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "ao-dc-argparse-"));
  try {
    const work = join(root, "work");
    mkdirSync(work);
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      _AO_HANDED_OFF: "1",
      AGENT_ORCHESTRATION_ASSETS: join(root, "assets.yaml"),
    };
    const run = (args: string[]): ReturnType<typeof runDispatchCheck> =>
      runDispatchCheck(args, {
        cwd: work,
        repoRoot: work,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
        env,
      });
    for (const args of handled) {
      const result = run(args);
      assert.equal(result.status, "handled", JSON.stringify(args));
      assert.deepEqual(readdirSync(work), [], JSON.stringify(args));
      const py = spawnSync("python3", ["-B", "-I", oracle, "dispatch-check", ...args], {
        cwd: work,
        env,
        input: "",
        encoding: "utf8",
      });
      assert.deepEqual(
        result,
        { status: "handled", exitCode: py.status, stdout: py.stdout, stderr: py.stderr },
        JSON.stringify(args),
      );
      assert.equal(existsSync(join(root, ".local")), false, JSON.stringify(args));
      assert.equal(existsSync(env.AGENT_ORCHESTRATION_ASSETS), false, JSON.stringify(args));
    }
    for (const args of deferred) assert.equal(run(args).status, "defer", JSON.stringify(args));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
