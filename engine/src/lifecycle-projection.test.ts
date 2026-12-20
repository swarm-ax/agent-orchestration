import assert from "node:assert/strict";
import test from "node:test";

import { receiveLifecycleHook } from "./lifecycle-events.ts";
import { projectLifecycle } from "./lifecycle-projection.ts";

function emit(raw: unknown) {
  const result = receiveLifecycleHook(raw, {});
  assert.equal(result.ok, true);
  return Object.freeze(result.event);
}

void test("projects an empty lifecycle stream deterministically", () => {
  const projection = projectLifecycle([]);
  assert.deepEqual(projection, {
    schema: 1,
    event_count: 0,
    session_count: 0,
    failure_count: 0,
    friction_count: 0,
    compaction_count: 0,
    sessions: [],
    signatures: [],
    latest_ts: null,
    dropped_rows: 0,
  });
});

void test("folds multi-session events without mutating inputs", () => {
  const e1 = emit({ event: "session.start", session_id: "b-sess", ts: "2026-12-19T10:00:00Z" });
  const e2 = emit({
    event: "context.compact",
    session_id: "b-sess",
    ts: "2026-12-19T10:05:00Z",
  });
  const e3 = emit({
    hook_event_name: "PostToolUseFailure",
    session_id: "b-sess",
    tool_name: "Bash",
    error: "exit 1",
    ts: "2026-12-19T10:06:00Z",
  });
  const e4 = emit({
    type: "tool_call_failed",
    thread_id: "a-sess",
    call_name: "bash",
    message: "exit 2",
    ts: "2026-12-19T10:07:00Z",
  });
  const e5 = emit({
    event: "friction.observed",
    session_id: "a-sess",
    tool: "git",
    reason: "stale lock",
    ts: "2026-12-19T10:08:00Z",
  });
  const e6 = emit({ event: "session.stop", session_id: "b-sess", ts: "2026-12-19T10:10:00Z" });

  const input = Object.freeze([e6, e4, e1, e5, e3, e2]);
  const first = projectLifecycle(input);
  const second = projectLifecycle(Object.freeze([e1, e2, e3, e4, e5, e6]));

  assert.deepEqual(first, second);
  assert.equal(first.event_count, 6);
  assert.equal(first.session_count, 4);
  assert.equal(first.failure_count, 2);
  assert.equal(first.friction_count, 1);
  assert.equal(first.compaction_count, 1);
  assert.equal(first.latest_ts, "2026-12-19T10:10:00Z");

  assert.deepEqual(
    first.sessions.map((s) => [
      s.harness,
      s.session_id,
      s.state,
      s.compaction_count,
      s.failure_count,
      s.friction_count,
    ]),
    [
      ["codex", "a-sess", "active", 0, 1, 0],
      ["generic", "a-sess", "active", 0, 0, 1],
      ["claude", "b-sess", "active", 0, 1, 0],
      ["generic", "b-sess", "stopped", 1, 0, 0],
    ],
  );
  assert.equal(first.signatures[0]?.count, 2);
  assert.equal(first.signatures[0].kind, "tool.failure");
});

void test("keeps sessions distinct across harnesses when sharing a raw session_id", () => {
  const start = emit({
    event: "session.start",
    session_id: "shared-id",
    ts: "2026-12-19T10:00:00Z",
  });
  const stop = emit({ type: "session_end", thread_id: "shared-id", ts: "2026-12-19T10:05:00Z" });
  const projection = projectLifecycle([start, stop]);
  assert.equal(projection.session_count, 2);
  assert.deepEqual(
    projection.sessions.map((s) => [s.harness, s.session_id, s.state, s.event_count]),
    [
      ["codex", "shared-id", "stopped", 1],
      ["generic", "shared-id", "active", 1],
    ],
  );
});

void test("orders timestamps by canonical instant rather than lexical text", () => {
  const stopEarlier = emit({
    event: "session.stop",
    session_id: "tz-1",
    ts: "2026-12-19T14:00:00Z",
  });
  const startLater = emit({
    event: "session.start",
    session_id: "tz-1",
    ts: "2026-12-19T10:00:00-05:00",
  });
  const projection = projectLifecycle([stopEarlier, startLater]);
  assert.equal(projection.sessions[0]?.state, "active");
  assert.equal(projection.latest_ts, "2026-12-19T10:00:00-05:00");
  assert.equal(projection.sessions[0].last_ts, "2026-12-19T10:00:00-05:00");
  assert.equal(projection.signatures[0]?.last_ts, "2026-12-19T10:00:00-05:00");
});

void test("separates raw redacted-prefixed IDs from derived sensitive session hashes", () => {
  const sensitive = emit({
    event: "session.start",
    session_id: "ghp_1234567890abcdefghijklmnop",
    ts: "2026-12-19T10:00:00Z",
  });
  const spoofedRaw = emit({
    event: "session.stop",
    session_id: sensitive.session_id,
    ts: "2026-12-19T10:05:00Z",
  });
  const escapedRaw = emit({
    event: "session.start",
    session_id: spoofedRaw.session_id,
    ts: "2026-12-19T10:06:00Z",
  });
  const projection = projectLifecycle([sensitive, spoofedRaw, escapedRaw]);
  assert.equal(projection.session_count, 3);
  assert.equal(new Set(projection.sessions.map((s) => s.session_id)).size, 3);
});

void test("keeps parent Claude session active on SubagentStop with separate agent_id", () => {
  const start = emit({
    hook_event_name: "SessionStart",
    session_id: "parent-1",
    ts: "2026-12-19T10:00:00Z",
  });
  const subStop = emit({
    hook_event_name: "SubagentStop",
    session_id: "parent-1",
    agent_id: "child-1",
    ts: "2026-12-19T10:01:00Z",
  });
  assert.equal(subStop.kind, "subagent.stop");
  const projection = projectLifecycle([start, subStop]);
  assert.equal(projection.session_count, 1);
  assert.equal(projection.sessions[0]?.harness, "claude");
  assert.equal(projection.sessions[0].session_id, "parent-1");
  assert.equal(projection.sessions[0].state, "active");
  assert.equal(projection.sessions[0].event_count, 2);
});
