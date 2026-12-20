import assert from "node:assert/strict";
import test from "node:test";

import { receiveLifecycleHook } from "./lifecycle-events.ts";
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
      kind: "turn.stop",
      ignored: 1,
    },
    {
      raw: { hook_event_name: "SessionEnd", session_id: "s-1" },
      kind: "session.stop",
      ignored: 0,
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
  assert.equal(result.event.reason_category, "timeout");
  assert.equal(result.event.reason_hash?.length, 16);
  assert.equal("reason" in result.event, false);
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

void test("classifies error reasons without emitting raw secrets, credentials, paths, or control chars", () => {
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
  assert.equal("reason" in result.event, false);
  assert.equal(result.event.reason_category, "other");
  assert.equal(result.event.reason_hash?.length, 16);
  const serialized = JSON.stringify(result);
  for (const forbidden of [
    "\u0007",
    "eyJhbGciOiJIUzI1NiJ9",
    "sk-1234567890",
    "ghp_1234567890",
    "user:pass",
    "key=secret",
    "/home/alice",
    "/Users/bob",
    "work/app",
    "proj",
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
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
    assert.equal(JSON.stringify(cleaned).includes(ch), false);
    assert.equal(cleaned.event.reason_category, "other");
    assert.equal(cleaned.event.reason_hash?.length, 16);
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
  const startRes = receiveLifecycleHook(claudeStart, {});
  const stopRes = receiveLifecycleHook(claudeStop, {});
  assert.equal(startRes.ok, true);
  assert.equal(stopRes.ok, true);
  assert.equal(startRes.event.harness, "claude");
  assert.equal(stopRes.event.harness, "claude");
  assert.equal(startRes.event.session_id, stopRes.event.session_id);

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
  const codexStartRes = receiveLifecycleHook(codexStart, {}, { harness: "codex" });
  const codexStopRes = receiveLifecycleHook(codexStop, {}, { harness: "codex" });
  assert.equal(codexStartRes.ok, true);
  assert.equal(codexStopRes.ok, true);
  assert.equal(codexStartRes.event.harness, "codex");
  assert.equal(codexStopRes.event.harness, "codex");
  assert.equal(codexStartRes.event.session_id, codexStopRes.event.session_id);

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
  assert.equal(forced.event.reason_category, "exit_error");
  assert.equal(forced.event.reason_hash?.length, 16);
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
      message: "command timed out",
      reason: "permission denied",
      error: "enoent",
      trigger: "cancelled",
    },
    {},
  );
  const messageOnly = receiveLifecycleHook(
    {
      type: "tool_call_failed",
      thread_id: "thr-prio",
      call_name: "shell",
      message: "command timed out",
    },
    {},
  );
  assert.equal(res.ok, true);
  assert.equal(messageOnly.ok, true);
  assert.equal(res.event.harness, "codex");
  assert.equal(res.event.tool, "shell");
  assert.equal(res.event.reason_category, "timeout");
  assert.equal(res.event.reason_hash, messageOnly.event.reason_hash);
  assert.equal(res.event.signature, messageOnly.event.signature);

  const fallbackTool = receiveLifecycleHook(
    { type: "tool_call_failed", thread_id: "demo", tool_name: "shell" },
    {},
  );
  assert.equal(fallbackTool.ok, true);
  assert.equal(fallbackTool.event.tool, "shell");

  const fallbackTrigger = receiveLifecycleHook(
    { type: "tool_call_failed", thread_id: "demo", trigger: "cancelled" },
    {},
  );
  assert.equal(fallbackTrigger.ok, true);
  assert.equal(fallbackTrigger.event.reason_category, "cancelled");
  assert.equal(fallbackTrigger.event.reason_hash?.length, 16);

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

void test("emits zero raw text for spaced npm, Windows, bracketed, and BOM-prefixed paths in reason", () => {
  const cases = [
    {
      input: "ENOENT: no such file or directory, open '/opt/private/customer-a/.env'",
      category: "enoent",
      leaks: ["/opt/private", "customer-a", ".env"],
    },
    {
      input: "npm error path /tmp/Customer A/package.json",
      category: "other",
      leaks: ["Customer", "A/package.json", "/tmp/"],
    },
    {
      input: String.raw`open C:\Users\Jane Doe\customer-a\.env failed`,
      category: "other",
      leaks: ["Jane", "Doe", "customer-a", ".env"],
    },
    {
      input: "failed reading [/opt/private/secret]",
      category: "other",
      leaks: ["/opt/private", "secret"],
    },
    {
      input: "\ufeff/opt/private/secret",
      category: "other",
      leaks: ["\ufeff", "/opt/private", "secret"],
    },
  ];
  const failure = (sessionId: string, error: string) =>
    receiveLifecycleHook(
      { hook_event_name: "PostToolUseFailure", session_id: sessionId, tool_name: "Read", error },
      {},
    );
  for (const item of cases) {
    const first = failure("p-1", item.input);
    const second = failure("p-2", item.input);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal("reason" in first.event, false);
    assert.equal(first.event.reason_category, item.category);
    assert.equal(first.event.reason_hash?.length, 16);
    assert.equal(first.event.reason_hash, second.event.reason_hash);
    assert.equal(first.event.signature, second.event.signature);
    const serialized = JSON.stringify(first);
    for (const leak of item.leaks) {
      assert.equal(serialized.includes(leak), false);
    }
  }
});

void test("emits turn.stop for Stop and legacy turn events and reserves session.stop for SessionEnd", () => {
  const seq = (opts?: { harness: "codex" }) =>
    ["Stop", "Stop", "SessionEnd"].map((hook_event_name) => {
      const r = receiveLifecycleHook({ hook_event_name, session_id: "multi-turn" }, {}, opts);
      assert.equal(r.ok, true);
      return r.event.kind;
    });
  assert.deepEqual(seq(), ["turn.stop", "turn.stop", "session.stop"]);
  assert.deepEqual(seq({ harness: "codex" }), ["turn.stop", "turn.stop", "session.stop"]);

  for (const raw of [
    { type: "agent-turn-complete", thread_id: "t-1" },
    { type: "turn_aborted", thread_id: "t-1" },
    { event: "turn.stop", session_id: "g-1" },
  ]) {
    const r = receiveLifecycleHook(raw, {});
    assert.equal(r.ok, true);
    assert.equal(r.event.kind, "turn.stop");
  }
  for (const raw of [
    { type: "session_end", thread_id: "t-1" },
    { event: "session.end", session_id: "g-1" },
    { event: "session.stop", session_id: "g-1" },
  ]) {
    const r = receiveLifecycleHook(raw, {});
    assert.equal(r.ok, true);
    assert.equal(r.event.kind, "session.stop");
  }
});
