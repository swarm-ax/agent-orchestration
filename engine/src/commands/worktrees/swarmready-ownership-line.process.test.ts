import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Exec } from "../../core/git-exec.ts";
import { row, scratch } from "./swarmready-adapter-fixture.process.test.ts";
import { retireWorktrees } from "./swarmready-adapter.ts";

/** A retire whose scripted `swarmready` really runs the ownership argv, with `script` as `orch`. */
async function withOwnership(t: TestContext, script: string, ownership = "unknown") {
  const { repo, assetsFile, env, dir } = scratch(t);
  const fake = join(dir, "fake orch");
  fs.writeFileSync(fake, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const outputs: string[] = [];
  const exec: Exec = ({ args }) => {
    const config = args[args.indexOf("--ownership") + 1] ?? "";
    const { command } = JSON.parse(fs.readFileSync(config, "utf8")) as { command: string[] };
    const [shell = "", flag = "", wrapper = "", name = "", log = "", , ...rest] = command;
    // A second run stands for SwarmReady's retry, whose failure must not replace the first one.
    for (const attempt of ["1", "2"]) {
      const argv = [flag, wrapper, name, log, fake, ...rest];
      const ran = spawnSync(shell, argv, { env: { ...env, ATTEMPT: attempt }, encoding: "utf8" });
      outputs.push(`${ran.status}:${ran.stdout}:${ran.stderr}`);
    }
    const data = [row("/w/a", { reason: "unknown-orchestration-owner", ownership })];
    const stdout = Buffer.from(JSON.stringify({ data, error: null }));
    return { kind: "exit", status: 0, stdout, stderr: Buffer.alloc(0) };
  };
  const report = await retireWorktrees({
    repoDir: repo,
    assetsFile,
    env,
    operation: "preview",
    mode: "manual",
    platform: "linux",
    exec,
    locate: () => Promise.resolve({ ok: true, path: "/bin/swarmready", source: "cache" }),
  });
  return { report, outputs };
}

const because = "action: ownership unknown, every checkout is kept: ";

void test("a failed ownership command names the first run's failure", async (t) => {
  const { report, outputs } = await withOwnership(
    t,
    `echo "note: installing" >&2; echo "orch: action: run install $ATTEMPT\tand rerun" >&2; printf out; exit 1`,
  );
  assert.equal(report.line, `${because}orch: action: run install 1 and rerun`);
  // Stdout and the exit status pass through.
  assert.equal(outputs[0], "1:out:");
});

void test("an incomplete ownership answer names the source failure", async (t) => {
  const { report } = await withOwnership(
    t,
    `echo "ownership: sessions: incomplete sessions export" >&2
echo "ownership: note: plans: p item 1 has no locator" >&2
echo '{"complete":false}'`,
  );
  assert.equal(report.line, `${because}ownership: sessions: incomplete sessions export`);
});

void test("an unusable ownership answer without a failure says it was rejected", async (t) => {
  const { report } = await withOwnership(t, `echo "note: x" >&2; echo '{}'`);
  assert.equal(report.line, `${because}SwarmReady rejected the ownership answer or it timed out`);
});

void test("a usable ownership answer adds no line", async (t) => {
  const { report } = await withOwnership(t, "echo warning >&2", "snapshot");
  assert.equal(report.line, undefined);
});
