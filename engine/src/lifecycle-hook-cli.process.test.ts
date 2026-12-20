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

  const rows = Array.from({ length: 2000 }, (_, i) =>
    JSON.stringify({ event: i === 1999 ? "session.stop" : "session.start", session_id: "cli-b" }),
  ).join("\n");
  const bulk = runCli(rows, {}, ["--project"]);
  assert.equal(bulk.status, 0);
  const parsedBulk = JSON.parse(bulk.stdout) as {
    event_count: number;
    dropped_rows: number;
    sessions: Array<{ state: string }>;
  };
  assert.equal(parsedBulk.event_count, 2000);
  assert.equal(parsedBulk.dropped_rows, 0);
  assert.equal(parsedBulk.sessions[0]?.state, "stopped");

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
    const roundTrip = runCli(res.stdout, {}, ["--project"]);
    assert.equal(roundTrip.status, 0);
    const parsedRt = JSON.parse(roundTrip.stdout) as {
      event_count: number;
      dropped_rows: number;
    };
    assert.equal(parsedRt.event_count, 1);
    assert.equal(parsedRt.dropped_rows, 0);
  }

  const claudeStart = runCli(
    JSON.stringify({ hook_event_name: "SessionStart", session_id: "rt-claude", model: "sonnet" }),
  );
  const claudeStop = runCli(JSON.stringify({ hook_event_name: "Stop", session_id: "rt-claude" }));
  const codexStart = runCli(
    JSON.stringify({ hook_event_name: "SessionStart", session_id: "rt-codex", model: "gpt-5.4" }),
    {},
    ["--harness", "codex"],
  );
  const codexStop = runCli(
    JSON.stringify({ hook_event_name: "Stop", session_id: "rt-codex" }),
    {},
    ["--harness", "codex"],
  );
  const envelopes = [claudeStart.stdout, claudeStop.stdout, codexStart.stdout, codexStop.stdout]
    .map((out) => out.trim())
    .join("\n");
  const fromEnvelopes = runCli(envelopes, {}, ["--project"]);
  assert.equal(fromEnvelopes.status, 0);
  const parsedEnvelopes = JSON.parse(fromEnvelopes.stdout) as {
    event_count: number;
    dropped_rows: number;
    sessions: Array<{ harness: string; session_id: string; state: string }>;
  };
  assert.equal(parsedEnvelopes.event_count, 4);
  assert.equal(parsedEnvelopes.dropped_rows, 0);
  assert.deepEqual(
    parsedEnvelopes.sessions.map((s) => [s.harness, s.session_id, s.state]),
    [
      ["claude", "rt-claude", "stopped"],
      ["codex", "rt-codex", "stopped"],
    ],
  );

  const bareEvents = [claudeStart.stdout, claudeStop.stdout, codexStart.stdout, codexStop.stdout]
    .map((out) => JSON.stringify((JSON.parse(out) as { event: unknown }).event))
    .join("\n");
  const fromEvents = runCli(bareEvents, {}, ["--project"]);
  assert.equal(fromEvents.status, 0);
  const parsedEvents = JSON.parse(fromEvents.stdout) as {
    event_count: number;
    dropped_rows: number;
    sessions: Array<{ harness: string; session_id: string; state: string }>;
  };
  assert.equal(parsedEvents.event_count, 4);
  assert.equal(parsedEvents.dropped_rows, 0);
  assert.deepEqual(
    parsedEvents.sessions.map((s) => [s.harness, s.session_id, s.state]),
    [
      ["claude", "rt-claude", "stopped"],
      ["codex", "rt-codex", "stopped"],
    ],
  );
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
