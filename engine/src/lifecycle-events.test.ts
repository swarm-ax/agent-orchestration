import assert from "node:assert/strict";
import test from "node:test";

import {
  isHooksEnabled,
  MAX_PAYLOAD_BYTES,
  receiveLifecycleHook,
  resolveSnapshotPath,
} from "./lifecycle-events.ts";
import { handleLifecycleCliInput } from "./lifecycle-hook-cli.ts";
import { pythonRegex } from "./parity/regex.ts";

const DEFAULT_SNAPSHOT_PATH = "state/lifecycle-snapshot.json";
const signaturePattern = pythonRegex(String.raw`\Alf1:tool\.failure:[0-9a-f]{16}\Z`);

void test("normalizes Claude hook payloads and tolerates unknown fields", () => {
  const cases = [
    {
      raw: { hook_event_name: "SessionStart", session_id: "s-1", extra_a: 1, extra_b: { x: 2 } },
      kind: "session.start",
      ignored: 2,
    },
    {
      raw: { hook_event_name: "PreCompact", session_id: "s-1", trigger: "auto" },
      kind: "context.compact",
      ignored: 0,
    },
    {
      raw: {
        hook_event_name: "PostToolUseFailure",
        session_id: "s-1",
        tool_name: "Bash",
        error: "exit code 1",
        cwd: "/home/alice/repo",
      },
      kind: "tool.failure",
      ignored: 1,
    },
    {
      raw: { hook_event_name: "Stop", session_id: "s-1", stop_hook_active: false },
      kind: "session.stop",
      ignored: 1,
    },
  ];

  for (const item of cases) {
    const result = receiveLifecycleHook(item.raw, {});
    assert.equal(result.ok, true);
    assert.equal(result.status, "emitted");
    assert.equal(result.fallback, false);
    assert.equal(result.fallback_mode, null);
    assert.equal(result.event.harness, "claude");
    assert.equal(result.event.kind, item.kind);
    assert.equal(result.event.session_id, "s-1");
    assert.equal(result.event.ignored_fields, item.ignored);
    assert.equal("extra_a" in result.event, false);
    assert.equal("cwd" in result.event, false);
  }
});

void test("normalizes Codex hook payloads and tolerates unknown fields", () => {
  const result = receiveLifecycleHook(
    {
      type: "tool_call_failed",
      thread_id: "thr-42",
      call_name: "shell",
      message: "command timed out",
      ts: "2026-12-19T12:00:00Z",
      provider_meta: { tokens: 123 },
    },
    {},
  );
  assert.equal(result.ok, true);
  assert.equal(result.event.harness, "codex");
  assert.equal(result.event.kind, "tool.failure");
  assert.equal(result.event.session_id, "thr-42");
  assert.equal(result.event.tool, "shell");
  assert.equal(result.event.reason, "command timed out");
  assert.equal(result.event.ts, "2026-12-19T12:00:00Z");
  assert.equal(result.event.ignored_fields, 1);
});

void test("normalizes generic JSON payloads including friction events", () => {
  const result = receiveLifecycleHook(
    JSON.stringify({
      event: "friction.observed",
      run_id: "run-9",
      tool: "git",
      reason: "lock contention on index",
      custom_flag: true,
    }),
    {},
  );
  assert.equal(result.ok, true);
  assert.equal(result.event.harness, "generic");
  assert.equal(result.event.kind, "friction.observed");
  assert.equal(result.event.session_id, "run-9");
  assert.equal(result.event.tool, "git");
  assert.equal(result.event.ignored_fields, 1);
});

void test("produces identical deterministic signatures across harnesses", () => {
  const claude = receiveLifecycleHook(
    {
      hook_event_name: "PostToolUseFailure",
      session_id: "claude-1",
      tool_name: "Bash",
      error: "Permission   denied  on  port 8080",
    },
    {},
  );
  const codex = receiveLifecycleHook(
    {
      type: "tool_call_failed",
      thread_id: "codex-99",
      call_name: "bash",
      message: "permission denied on port 9090",
    },
    {},
  );
  const generic = receiveLifecycleHook(
    {
      event: "tool.failure",
      session_id: "gen-7",
      tool: "BASH",
      reason: "permission denied on port 1234",
    },
    {},
  );

  assert.equal(claude.ok, true);
  assert.equal(codex.ok, true);
  assert.equal(generic.ok, true);
  const folded = receiveLifecycleHook(
    {
      event: "tool.failure",
      session_id: "gen-8",
      tool: "bash",
      reason: "permission denied on port 42",
    },
    {},
  );
  assert.equal(folded.ok, true);
  assert.equal(claude.event.signature, codex.event.signature);
  assert.equal(codex.event.signature, generic.event.signature);
  assert.equal(claude.event.signature, folded.event.signature);
  assert.match(claude.event.signature, signaturePattern);
});

void test("redacts secrets, URL credentials, and home paths and strips control chars in reason", () => {
  const result = receiveLifecycleHook(
    {
      event: "tool.failure",
      session_id: "s-sec",
      tool: "curl",
      reason:
        "bad\u0007token Bearer eyJhbGciOiJIUzI1NiJ9.abc sk-1234567890abcdefghij ghp_1234567890abcdefghijklmnop https://user:pass@example.com/api?key=secret#frag /home/alice/work/app /Users/bob/proj",
    },
    {},
  );
  assert.equal(result.ok, true);
  const reason = result.event.reason ?? "";
  assert.equal(reason.includes("\u0007"), false);
  assert.equal(reason.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.equal(reason.includes("sk-1234567890"), false);
  assert.equal(reason.includes("ghp_1234567890"), false);
  assert.equal(reason.includes("user:pass"), false);
  assert.equal(reason.includes("key=secret"), false);
  assert.equal(reason.includes("/home/alice"), false);
  assert.equal(reason.includes("/Users/bob"), false);
  assert.equal(reason.includes("[redacted]"), true);
  assert.equal(reason.includes("<home>/work/app"), true);
  assert.equal(reason.includes("<home>/proj"), true);
});

void test("rejects control-character injection in identifier fields with fail-open fallback", () => {
  const injected = [
    { event: "session.start", session_id: "bad\nid" },
    { event: "session.start\u0000", session_id: "ok-id" },
    { event: "tool.failure", session_id: "ok-id", tool: "bash\r\nrm" },
    { hook_event_name: "Stop", session_id: "ok\u001b[31m" },
  ];
  for (const raw of injected) {
    const result = receiveLifecycleHook(raw, {});
    assert.equal(result.ok, false);
    assert.equal(result.status, "fallback");
    assert.equal(result.fallback, true);
    assert.equal(result.fallback_mode, "snapshot");
    assert.equal(result.fallback_path, DEFAULT_SNAPSHOT_PATH);
  }
});

void test("fails open with visible fallback on malformed inputs", () => {
  const malformed: unknown[] = [
    "{not json",
    "[]",
    "null",
    42,
    null,
    undefined,
    {},
    { event: "unknown.event", session_id: "s-1" },
    { event: 123, session_id: "s-1" },
    "x".repeat(70_000),
  ];
  for (const raw of malformed) {
    const result = receiveLifecycleHook(raw, {});
    assert.equal(result.ok, false);
    assert.equal(result.status, "fallback");
    assert.equal(result.fallback, true);
    assert.equal(result.fallback_mode, "snapshot");
    assert.equal(result.reason.length > 0, true);
  }
});

void test("respects AO_HOOKS=0 kill switch and custom snapshot path override", () => {
  const result = receiveLifecycleHook(
    { hook_event_name: "SessionStart", session_id: "s-1" },
    { AO_HOOKS: "0", AO_LIFECYCLE_SNAPSHOT_PATH: "state/custom-snapshot.json" },
  );
  assert.equal(result.ok, false);
  assert.equal(result.status, "disabled");
  assert.equal(result.fallback, true);
  assert.equal(result.fallback_mode, "snapshot");
  assert.equal(result.fallback_path, "state/custom-snapshot.json");
});

void test("parses CLI flags and respects payload limits and hook helpers", () => {
  assert.equal(isHooksEnabled({}), true);
  assert.equal(isHooksEnabled({ AO_HOOKS: "0" }), false);
  assert.equal(resolveSnapshotPath({}), DEFAULT_SNAPSHOT_PATH);
  assert.equal(
    resolveSnapshotPath({ AO_LIFECYCLE_SNAPSHOT_PATH: "env.json" }, "flag.json"),
    "flag.json",
  );

  const forced = handleLifecycleCliInput(
    JSON.stringify({ event: "session.start", session_id: "c-1" }),
    ["--harness", "generic", "--snapshot-path", "alt.json"],
    {},
  );
  assert.equal("ok" in forced && forced.ok, true);
  if ("ok" in forced && forced.ok) {
    assert.equal(forced.event.harness, "generic");
  }

  const projected = handleLifecycleCliInput(
    [
      JSON.stringify({ event: "session.start", session_id: "c-1" }),
      "{broken",
      JSON.stringify({ event: "session.stop", session_id: "c-1" }),
    ].join("\n"),
    ["--project"],
    {},
  );
  assert.equal("session_count" in projected && projected.session_count, 1);
  if ("session_count" in projected) {
    assert.equal(projected.event_count, 2);
  }

  const oversized = handleLifecycleCliInput(
    "x".repeat(MAX_PAYLOAD_BYTES + 1),
    ["--snapshot-path", "alt.json"],
    {},
  );
  assert.equal("ok" in oversized && oversized.ok, false);
  if ("ok" in oversized && !oversized.ok) {
    assert.equal(oversized.fallback_path, "alt.json");
  }
});

void test("never reflects unknown event names and protects sensitive identifiers", () => {
  const secretEvent = "secret_event_ghp_1234567890abcdefghijklmnop";
  const unknown = receiveLifecycleHook({ event: secretEvent, session_id: "s-1" }, {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.status, "fallback");
  assert.equal(unknown.reason.includes(secretEvent), false);
  assert.equal(unknown.reason.includes("ghp_"), false);

  const sensitiveSessions = [
    "ghp_1234567890abcdefghijklmnop",
    "Bearer",
    "Bearer eyJhbGciOiJIUzI1NiJ9.secret",
    "https://user:pass@example.com/hook?token=abc",
    "/home/alice/private/session",
    String.raw`C:\Users\bob\private\session`,
  ];
  for (const rawId of sensitiveSessions) {
    const first = receiveLifecycleHook({ event: "session.start", session_id: rawId }, {});
    const second = receiveLifecycleHook({ event: "session.stop", session_id: rawId }, {});
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.event.session_id.startsWith("redacted:"), true);
    assert.equal(first.event.session_id, second.event.session_id);
    assert.equal(first.event.session_id.includes(rawId), false);
  }

  const sensitiveTool = receiveLifecycleHook(
    { event: "tool.failure", session_id: "s-1", tool: "ghp_1234567890abcdefghijklmnop" },
    {},
  );
  assert.equal(sensitiveTool.ok, false);
  assert.equal(sensitiveTool.status, "fallback");
  assert.equal(sensitiveTool.reason.includes("ghp_"), false);
});

void test("rejects bidi controls in identifiers and strips them from reason", () => {
  const bidiSamples = [
    "\u061c",
    "\u200e",
    "\u200f",
    "\u202a",
    "\u202b",
    "\u202c",
    "\u202d",
    "\u202e",
    "\u2066",
    "\u2067",
    "\u2068",
    "\u2069",
  ];
  for (const ch of bidiSamples) {
    const badId = receiveLifecycleHook({ event: "session.start", session_id: `s${ch}1` }, {});
    assert.equal(badId.ok, false);
    assert.equal(badId.status, "fallback");

    const badTool = receiveLifecycleHook(
      { event: "tool.failure", session_id: "s-1", tool: `bash${ch}x` },
      {},
    );
    assert.equal(badTool.ok, false);
    assert.equal(badTool.status, "fallback");

    const cleaned = receiveLifecycleHook(
      { event: "tool.failure", session_id: "s-1", tool: "bash", reason: `a${ch}b` },
      {},
    );
    assert.equal(cleaned.ok, true);
    assert.equal((cleaned.event.reason ?? "").includes(ch), false);
  }
});

void test("keeps Claude SessionStart with model on claude and supports --harness codex native hooks", () => {
  const claudeStart = {
    session_id: "claude-shared-1",
    hook_event_name: "SessionStart",
    model: "claude-sonnet-4",
  };
  const claudeStop = {
    session_id: "claude-shared-1",
    hook_event_name: "Stop",
  };
  const claudeProjected = handleLifecycleCliInput(
    [JSON.stringify(claudeStart), JSON.stringify(claudeStop)].join("\n"),
    ["--project"],
    {},
  );
  assert.equal("session_count" in claudeProjected && claudeProjected.session_count, 1);
  if ("session_count" in claudeProjected) {
    assert.equal(claudeProjected.sessions[0]?.harness, "claude");
    assert.equal(claudeProjected.sessions[0].state, "stopped");
  }

  const codexStart = {
    session_id: "codex-native-1",
    transcript_path: "/home/alice/.codex/transcript.jsonl",
    cwd: "/home/alice/repo",
    hook_event_name: "SessionStart",
    model: "gpt-5.4",
    source: "startup",
  };
  const codexStop = {
    session_id: "codex-native-1",
    hook_event_name: "Stop",
  };
  const codexProjected = handleLifecycleCliInput(
    [JSON.stringify(codexStart), JSON.stringify(codexStop)].join("\n"),
    ["--project", "--harness", "codex"],
    {},
  );
  assert.equal("session_count" in codexProjected && codexProjected.session_count, 1);
  if ("session_count" in codexProjected) {
    assert.equal(codexProjected.sessions[0]?.harness, "codex");
    assert.equal(codexProjected.sessions[0].state, "stopped");
  }

  const forced = receiveLifecycleHook(
    {
      session_id: "codex-native-2",
      hook_event_name: "PostToolUseFailure",
      tool_name: "shell",
      error: "command failed",
    },
    {},
    { harness: "codex" },
  );
  assert.equal(forced.ok, true);
  assert.equal(forced.event.harness, "codex");
  assert.equal(forced.event.kind, "tool.failure");
  assert.equal(forced.event.tool, "shell");
  assert.equal(forced.event.reason, "command failed");
});

void test("protects POSIX spaced paths, Windows forward-slash paths, and UNC paths in identifiers", () => {
  const pathSamples = [
    "/opt/my app/secret",
    "/var/log/my file.log",
    "/ private/a",
    "///opt/private/a",
    "/ /a",
    "prefix:///opt/private/a",
    "C:/Users/alice/private",
    "D:/foo/bar",
    String.raw`\\server\share\secret`,
    "//server/share/secret",
  ];
  for (const rawPath of pathSamples) {
    const asSession = receiveLifecycleHook({ event: "session.start", session_id: rawPath }, {});
    assert.equal(asSession.ok, true);
    assert.equal(asSession.event.session_id.startsWith("redacted:"), true);
    assert.equal(asSession.event.session_id.includes(rawPath), false);

    const asTool = receiveLifecycleHook(
      { event: "tool.failure", session_id: "s-1", tool: rawPath },
      {},
    );
    assert.equal(asTool.ok, false);
    assert.equal(asTool.status, "fallback");
    assert.equal(asTool.reason.includes(rawPath), false);
  }
});

void test("rejects impossible calendar dates and accepts valid leap dates", () => {
  for (const badTs of ["2026-02-29T12:00:00Z", "2026-04-31T12:00:00-05:00"]) {
    const res = receiveLifecycleHook({ event: "session.start", session_id: "d-1", ts: badTs }, {});
    assert.equal(res.ok, false);
    assert.equal(res.status, "fallback");
  }
  const leap = receiveLifecycleHook(
    { event: "session.start", session_id: "d-1", ts: "2024-02-29T12:00:00Z" },
    {},
  );
  assert.equal(leap.ok, true);
  assert.equal(leap.event.ts, "2024-02-29T12:00:00Z");
});

void test("preserves legacy Codex message->reason->error->trigger priority and validates tool_name/trigger aliases", () => {
  const res = receiveLifecycleHook(
    {
      type: "tool_call_failed",
      thread_id: "thr-prio",
      call_name: "shell",
      tool: "fallback-tool",
      tool_name: "last-tool",
      message: "msg-first",
      reason: "reason-second",
      error: "error-third",
      trigger: "trigger-fourth",
    },
    {},
  );
  assert.equal(res.ok, true);
  assert.equal(res.event.harness, "codex");
  assert.equal(res.event.tool, "shell");
  assert.equal(res.event.reason, "msg-first");

  const fallbackTool = receiveLifecycleHook(
    { type: "tool_call_failed", thread_id: "demo", tool_name: "shell" },
    {},
  );
  assert.equal(fallbackTool.ok, true);
  assert.equal(fallbackTool.event.tool, "shell");

  const fallbackTrigger = receiveLifecycleHook(
    { type: "tool_call_failed", thread_id: "demo", trigger: "retry" },
    {},
  );
  assert.equal(fallbackTrigger.ok, true);
  assert.equal(fallbackTrigger.event.reason, "retry");

  for (const bad of [
    { type: "tool_call_failed", thread_id: "demo", tool_name: 42 },
    { type: "tool_call_failed", thread_id: "demo", trigger: 42 },
  ]) {
    const rejected = receiveLifecycleHook(bad, {});
    assert.equal(rejected.ok, false);
    assert.equal(rejected.status, "fallback");
  }
});

void test("rejects wrong types in recognized optional fields while tolerating unknown keys", () => {
  const invalidCases = [
    { event: "tool.failure", session_id: "s-1", tool: 42 },
    { event: "tool.failure", session_id: "s-1", reason: ["bad"] },
    { event: "tool.failure", session_id: "s-1", timestamp: 1700000000 },
    { event: "tool.failure", session_id: "s-1", ts: true },
    { hook_event_name: "PostToolUseFailure", session_id: "s-1", tool_name: { name: "bash" } },
    { event: "tool.failure", session_id: "s-1", timestamp: "2026-99-99T99:99:99Z" },
  ];
  for (const raw of invalidCases) {
    const result = receiveLifecycleHook(raw, {});
    assert.equal(result.ok, false);
    assert.equal(result.status, "fallback");
    assert.equal(result.fallback, true);
  }

  const withUnknown = receiveLifecycleHook(
    { event: "tool.failure", session_id: "s-1", tool: "bash", unknown_num: 42, unknown_arr: [1] },
    {},
  );
  assert.equal(withUnknown.ok, true);
  assert.equal(withUnknown.event.ignored_fields, 2);
});

void test("project CLI handles 2000 valid rows and reports dropped or all-invalid rows", () => {
  const rows: string[] = [];
  for (let i = 0; i < 2000; i += 1) {
    const event = i === 1999 ? "session.stop" : "session.start";
    rows.push(
      JSON.stringify({
        event,
        session_id: "bulk-1",
        ts: new Date(Date.UTC(2026, 11, 19, 10, 0, i)).toISOString(),
      }),
    );
  }
  const bulk = handleLifecycleCliInput(rows.join("\n"), ["--project"], {});
  assert.equal("session_count" in bulk && bulk.event_count, 2000);
  if ("session_count" in bulk) {
    assert.equal(bulk.dropped_rows, 0);
    assert.equal(bulk.sessions[0]?.state, "stopped");
  }

  const mixed = handleLifecycleCliInput(
    [
      JSON.stringify({ event: "session.start", session_id: "m-1" }),
      "{broken",
      JSON.stringify({ event: "session.stop", session_id: "m-1" }),
    ].join("\n"),
    ["--project"],
    {},
  );
  assert.equal("session_count" in mixed && mixed.event_count, 2);
  if ("session_count" in mixed) {
    assert.equal(mixed.dropped_rows, 1);
  }

  const allInvalid = handleLifecycleCliInput("{broken\n[]\n", ["--project"], {});
  assert.equal("ok" in allInvalid && allInvalid.ok, false);
  if ("ok" in allInvalid && !allInvalid.ok) {
    assert.equal(allInvalid.status, "fallback");
    assert.equal(allInvalid.fallback, true);
  }

  const emptyValid = handleLifecycleCliInput("\n  \n", ["--project"], {});
  assert.equal("session_count" in emptyValid && emptyValid.event_count, 0);
  if ("session_count" in emptyValid) {
    assert.equal(emptyValid.dropped_rows, 0);
  }
});
