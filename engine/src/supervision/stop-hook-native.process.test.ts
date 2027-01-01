// The positive case of `orch hook stop` on the executable named by AO_TEST_NATIVE_BIN (CI passes the
// compiled binary; without it, src/native.ts on Node), and the count of unexpected exceptions.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import {
  contractJson,
  makeEnv,
  NATIVE_ENTRY,
  OWN_PLAN_READY,
  writeStubSnapshot,
} from "./fixtures/stop-hook.ts";
import { runStopHookCli } from "./stop-hook.ts";

const binary = process.env.AO_TEST_NATIVE_BIN;
const entry = binary === undefined ? [process.execPath, NATIVE_ENTRY] : [binary];

function readyHost(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const body = `process.stdout.write(${JSON.stringify(contractJson("t-owner-1"))});`;
  const { stateDir, env } = makeEnv(t, {
    snapshotCmd: writeStubSnapshot(tmp, body),
    plan: OWN_PLAN_READY,
  });
  const counters = () =>
    JSON.parse(
      readFileSync(join(stateDir, "agent-orchestration", "hook-stop-counters.json"), "utf8"),
    ) as Record<string, unknown>;
  const hook = (args: string[] = []) =>
    spawnSync(entry[0] ?? "", [...entry.slice(1), "hook", "stop", ...args], {
      input: JSON.stringify({ stop_hook_active: false }),
      encoding: "utf8",
      env,
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
  return { env, counters, hook };
}

void test("native-safe: hook stop blocks on ready work and counts one continuation", (t) => {
  const { counters, hook } = readyHost(t);
  const run = hook();
  const counted = counters();
  assert.equal(counted.last_error, null);
  assert.deepEqual([run.status, run.stderr], [0, ""]);
  assert.deepEqual(JSON.parse(run.stdout), {
    decision: "block",
    reason: "Ready work remains: I2. Continue with it before waiting.",
  });
  assert.equal(counted.invocations, 1);
  assert.equal(counted.continuations_emitted, 1);
  assert.equal(counted.internal_errors, 0);
  assert.ok(hook(["--status"]).stdout.endsWith("\ninternal_errors: 0\nlast_error: none\n"));
});

void test("an unexpected exception answers {} and counts only its class", async (t) => {
  const { env, counters, hook } = readyHost(t);
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
  assert.ok(stdin);
  t.after(() => Object.defineProperty(process, "stdin", stdin));
  for (const [error, name] of [
    [new RangeError("PRIVATE_TEXT"), "RangeError"],
    [Object.assign(new Error("x"), { name: "PRIVATE /path" }), "Unknown"],
  ] as const) {
    Object.defineProperty(process, "stdin", {
      configurable: true,
      value: [Buffer.from("{}")],
    });
    let calls = 0;
    let out = "";
    // The second reading of the clock happens while the snapshot is validated.
    const clock = () => {
      calls += 1;
      if (calls > 1) throw error;
      return Date.now();
    };
    const status = await runStopHookCli([], env, (text) => (out += text), clock);
    assert.deepEqual([status, out], [0, "{}\n"]);
    assert.equal(counters().last_error, name);
  }
  const text = JSON.stringify(counters());
  assert.equal(text.includes("PRIVATE"), false, text);
  assert.equal(counters().invocations, 2);
  assert.equal(counters().continuations_emitted, 0);
  assert.ok(hook(["--status"]).stdout.endsWith("\ninternal_errors: 2\nlast_error: Unknown\n"));
});
