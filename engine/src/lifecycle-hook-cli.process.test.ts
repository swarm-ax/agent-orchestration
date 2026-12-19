// Subprocess smoke test: verifies the actual stdin/stdout JSON contract and fail-open exit code 0
// when a harness invokes lifecycle-hook-cli.ts directly via node.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

const cliPath = join(import.meta.dirname, "lifecycle-hook-cli.ts");

function runCli(input: string, env: NodeJS.ProcessEnv = {}, args: string[] = []) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    input,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

void test("CLI emits normalized JSON on valid input and fails open with exit 0 on malformed or disabled", () => {
  const ok = runCli(JSON.stringify({ hook_event_name: "SessionStart", session_id: "cli-1" }));
  assert.equal(ok.status, 0);
  const parsedOk = JSON.parse(ok.stdout) as {
    ok: boolean;
    status: string;
    event?: { kind: string };
  };
  assert.equal(parsedOk.ok, true);
  assert.equal(parsedOk.status, "emitted");
  assert.equal(parsedOk.event?.kind, "session.start");

  const bad = runCli("{broken");
  assert.equal(bad.status, 0);
  const parsedBad = JSON.parse(bad.stdout) as { ok: boolean; status: string; fallback: boolean };
  assert.equal(parsedBad.ok, false);
  assert.equal(parsedBad.status, "fallback");
  assert.equal(parsedBad.fallback, true);

  const disabled = runCli(JSON.stringify({ event: "session.stop", session_id: "cli-1" }), {
    AO_HOOKS: "0",
  });
  assert.equal(disabled.status, 0);
  const parsedDisabled = JSON.parse(disabled.stdout) as {
    ok: boolean;
    status: string;
    fallback_mode: string;
  };
  assert.equal(parsedDisabled.ok, false);
  assert.equal(parsedDisabled.status, "disabled");
  assert.equal(parsedDisabled.fallback_mode, "snapshot");
});
