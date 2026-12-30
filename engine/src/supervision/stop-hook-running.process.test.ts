import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import {
  assetsYaml,
  contractJson,
  hookRunner,
  makeEnv,
  OWN_PLAN_READY,
  writeStubSnapshot,
} from "./fixtures/stop-hook.ts";

const runHook = hookRunner(spawnSync);

void test("running, waiting, idle and completed snapshots can continue with only monitors or no tasks", (t) => {
  const { dir, configDir, plansDir, env } = makeEnv(t, { plan: OWN_PLAN_READY });
  for (const overrides of [
    { status: "running", pendingTasks: [] },
    { status: "running" },
    { status: "waiting", pendingTasks: [] },
    { status: "idle", pendingTasks: [] },
    { status: "completed", pendingTasks: [] },
  ]) {
    const cmd = writeStubSnapshot(
      dir,
      `process.stdout.write(${JSON.stringify(contractJson("t-owner-1", overrides))});`,
    );
    writeFileSync(join(configDir, "assets.yaml"), assetsYaml(plansDir, cmd));
    const res = runHook({ ...env, XDG_STATE_HOME: mkdtempSync(join(dir, "state-")) }, "{}");
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(
      JSON.parse(res.stdout),
      {
        decision: "block",
        reason: "Ready work remains: I2. Continue with it before waiting.",
      },
      JSON.stringify(overrides),
    );
  }
});

void test("same item and plan content stay quiet until 30 minutes after the notice", (t) => {
  const start = Date.parse("2026-01-02T03:04:05Z");
  const cooldown = 30 * 60_000;
  const { dir, configDir, plansDir, env } = makeEnv(t, { plan: OWN_PLAN_READY });
  const plan = join(plansDir, "p-one.md");
  const entry = join(import.meta.dirname, "stop-hook.ts");
  function at(elapsed: number, decision: "block" | undefined): void {
    const now = start + elapsed;
    const snapshot = contractJson("t-owner-1", {}, new Date(now).toISOString());
    const cmd = writeStubSnapshot(dir, `process.stdout.write(${JSON.stringify(snapshot)});`);
    writeFileSync(join(configDir, "assets.yaml"), assetsYaml(plansDir, cmd));
    const res = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
      import { runStopHookCli } from ${JSON.stringify(entry)};
      process.exitCode = await runStopHookCli([], process.env, undefined, () => ${now});
    `,
      ],
      { input: "{}", encoding: "utf8", env, timeout: 15_000 },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(
      JSON.parse(res.stdout),
      decision === undefined
        ? {}
        : {
            decision,
            reason: "Ready work remains: I2. Continue with it before waiting.",
          },
    );
  }
  at(0, "block");
  at(1, undefined);
  writeFileSync(plan, OWN_PLAN_READY + "\nPlan prose changed.\n");
  at(2, "block");
  writeFileSync(plan, OWN_PLAN_READY);
  at(cooldown - 1, undefined);
  at(cooldown, "block");
});
