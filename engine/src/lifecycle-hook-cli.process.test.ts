// Subprocess smoke test: verifies the actual stdin/stdout JSON contract and fail-open exit code 0
// when a harness invokes lifecycle-hook-cli.ts directly via node.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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

void test("CLI emits normalized JSON on valid input, leaks zero raw error text, and fails open with exit 0", () => {
  const ok = runCli(JSON.stringify({ hook_event_name: "SessionStart", session_id: "cli-1" }));
  assert.equal(ok.status, 0);
  const parsedOk = JSON.parse(ok.stdout) as {
    ok: boolean;
    status: string;
    event?: { kind: string; harness: string };
  };
  assert.equal(parsedOk.ok, true);
  assert.equal(parsedOk.status, "emitted");
  assert.equal(parsedOk.event?.kind, "session.start");
  assert.equal(parsedOk.event.harness, "claude");

  const codex = runCli(
    JSON.stringify({ hook_event_name: "SessionStart", session_id: "cli-2", model: "gpt-5.4" }),
    {},
    ["--harness", "codex"],
  );
  assert.equal(codex.status, 0);
  const parsedCodex = JSON.parse(codex.stdout) as {
    ok: boolean;
    event?: { kind: string; harness: string };
  };
  assert.equal(parsedCodex.ok, true);
  assert.equal(parsedCodex.event?.harness, "codex");
  assert.equal(parsedCodex.event.kind, "session.start");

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

  for (const args of [[], ["--harness", "codex"]]) {
    const kinds = ["Stop", "Stop", "SessionEnd"].map((hook_event_name) => {
      const res = runCli(JSON.stringify({ hook_event_name, session_id: "cli-seq" }), {}, args);
      assert.equal(res.status, 0);
      const parsed = JSON.parse(res.stdout) as { ok: boolean; event?: { kind: string } };
      assert.equal(parsed.ok, true);
      return parsed.event?.kind;
    });
    assert.deepEqual(kinds, ["turn.stop", "turn.stop", "session.stop"]);
  }
  for (const legacyType of ["agent-turn-complete", "turn_aborted"]) {
    const res = runCli(JSON.stringify({ type: legacyType, thread_id: "cli-leg" }));
    assert.equal(res.status, 0);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; event?: { kind: string } };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.event?.kind, "turn.stop");
  }

  for (const diag of [
    {
      error: "ENOENT: no such file or directory, open '/opt/private/customer-a/.env'",
      category: "enoent",
      leaks: ["/opt/private", "customer-a", ".env"],
    },
    {
      error: "npm error path /tmp/Customer A/package.json",
      category: "other",
      leaks: ["Customer", "A/package.json", "/tmp/"],
    },
    {
      error: String.raw`open C:\Users\Jane Doe\customer-a\.env failed`,
      category: "other",
      leaks: ["Jane", "Doe", "customer-a", ".env"],
    },
    {
      error: "open [/opt/private/secret] failed",
      category: "other",
      leaks: ["/opt/private", "secret"],
    },
    {
      error: "\ufeff/opt/private/secret",
      category: "other",
      leaks: ["\ufeff", "/opt/private", "secret"],
    },
  ]) {
    const res = runCli(
      JSON.stringify({
        hook_event_name: "PostToolUseFailure",
        session_id: "claude-diag",
        tool_name: "Read",
        error: diag.error,
      }),
    );
    assert.equal(res.status, 0);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      event?: { reason_category: string | null; reason_hash: string | null };
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.event?.reason_category, diag.category);
    assert.equal(parsed.event.reason_hash?.length, 16);
    assert.equal("reason" in parsed.event, false);
    for (const leak of diag.leaks) {
      assert.equal(res.stdout.includes(leak), false);
    }
  }
});

void test("CLI stops reading oversized stdin without waiting for EOF and fails open with exit 0", async () => {
  const child = spawn(process.execPath, [cliPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  // Intentionally do NOT call child.stdin.end() so the test proves overflow returns before EOF.
  child.stdin.on("error", () => undefined);
  child.stdin.write(Buffer.alloc(70_000, "x"));

  const status = await exited;
  assert.equal(status, 0);
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    ok: boolean;
    status: string;
    fallback: boolean;
    reason: string;
  };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.status, "fallback");
  assert.equal(parsed.fallback, true);
  assert.equal(parsed.reason.includes("size limit"), true);
});
