import assert from "node:assert/strict";
import test from "node:test";

import { receiveLifecycleHook } from "./lifecycle-events.ts";
import { projectLifecycle } from "./lifecycle-projection.ts";

function emit(raw: unknown, harness?: "claude" | "codex" | "generic") {
  const result = receiveLifecycleHook(raw, {}, harness === undefined ? {} : { harness });
  assert.equal(result.ok, true);
  return Object.freeze(result.event);
}

void test("projects an empty lifecycle stream deterministically", () => {
  assert.deepEqual(projectLifecycle([]), {
    schema: 1,
    event_count: 0,
    session_count: 0,
    turn_stop_count: 0,
    failure_count: 0,
    friction_count: 0,
    compaction_count: 0,
    sessions: [],
    signatures: [],
    latest_ts: null,
    dropped_rows: 0,
  });
});

void test("folds multi-session events deterministically without mutating inputs", () => {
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

  const first = projectLifecycle(Object.freeze([e6, e4, e1, e5, e3, e2]));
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

void test("keeps sessions distinct across harnesses and separates redacted namespaces", () => {
  const genericStart = emit({
    event: "session.start",
    session_id: "shared-id",
    ts: "2026-12-19T10:00:00Z",
  });
  const codexStop = emit({
    type: "session_end",
    thread_id: "shared-id",
    ts: "2026-12-19T10:05:00Z",
  });
  const cross = projectLifecycle([genericStart, codexStop]);
  assert.equal(cross.session_count, 2);
  assert.deepEqual(
    cross.sessions.map((s) => [s.harness, s.session_id, s.state]),
    [
      ["codex", "shared-id", "stopped"],
      ["generic", "shared-id", "active"],
    ],
  );

  const sensitive = emit({ event: "session.start", session_id: "ghp_1234567890abcdefghijklmnop" });
  const spoofedRaw = emit({ event: "session.stop", session_id: sensitive.session_id });
  const escapedRaw = emit({ event: "session.start", session_id: spoofedRaw.session_id });
  const ns = projectLifecycle([sensitive, spoofedRaw, escapedRaw]);
  assert.equal(ns.session_count, 3);
  assert.equal(new Set(ns.sessions.map((s) => s.session_id)).size, 3);
});

void test("orders fully timestamped sessions by canonical instant and preserves capture order when timestamps are missing", () => {
  // All timestamped: T2 (10:00-05:00 = 15:00Z) sorts after T1 (14:00Z) -> active.
  const stopT1 = emit({ event: "session.stop", session_id: "tz-1", ts: "2026-12-19T14:00:00Z" });
  const startT2 = emit({
    event: "session.start",
    session_id: "tz-1",
    ts: "2026-12-19T10:00:00-05:00",
  });
  const byTs = projectLifecycle([startT2, stopT1]);
  assert.equal(byTs.sessions[0]?.state, "active");
  assert.equal(byTs.sessions[0].last_kind, "session.start");
  assert.equal(byTs.sessions[0].last_ts, "2026-12-19T10:00:00-05:00");
  assert.equal(byTs.latest_ts, "2026-12-19T10:00:00-05:00");

  // Missing ts on SessionStart -> capture order keeps SessionEnd last -> stopped.
  const startNoTs = emit({ hook_event_name: "SessionStart", session_id: "mix-1" });
  const endWithTs = emit({
    hook_event_name: "SessionEnd",
    session_id: "mix-1",
    ts: "2026-12-19T12:00:00Z",
  });
  const mix1 = projectLifecycle([startNoTs, endWithTs]);
  assert.equal(mix1.sessions[0]?.state, "stopped");
  assert.equal(mix1.sessions[0].last_kind, "session.stop");
  assert.equal(mix1.sessions[0].last_ts, "2026-12-19T12:00:00Z");

  // Missing ts on SessionEnd -> capture order keeps SessionEnd last -> stopped, max ts preserved.
  const startWithTs = emit({
    hook_event_name: "SessionStart",
    session_id: "mix-2",
    ts: "2026-12-19T12:00:00Z",
  });
  const endNoTs = emit({ hook_event_name: "SessionEnd", session_id: "mix-2" });
  const mix2 = projectLifecycle([startWithTs, endNoTs]);
  assert.equal(mix2.sessions[0]?.state, "stopped");
  assert.equal(mix2.sessions[0].last_kind, "session.stop");
  assert.equal(mix2.sessions[0].last_ts, "2026-12-19T12:00:00Z");
  assert.equal(mix2.latest_ts, "2026-12-19T12:00:00Z");

  // Fully timestamp-less sequence stays in capture order.
  const noTsStart = emit({ hook_event_name: "SessionStart", session_id: "no-ts" });
  const noTsStop = emit({ hook_event_name: "Stop", session_id: "no-ts" });
  const noTsEnd = emit({ hook_event_name: "SessionEnd", session_id: "no-ts" });
  const noTsProj = projectLifecycle([noTsStart, noTsStop, noTsEnd]);
  assert.equal(noTsProj.sessions[0]?.state, "stopped");
  assert.equal(noTsProj.sessions[0].turn_stop_count, 1);
  assert.equal(noTsProj.latest_ts, null);
});

void test("keeps sessions active on turn.stop and subagent.stop until session.stop", () => {
  const start = emit(
    { hook_event_name: "SessionStart", session_id: "p-1", ts: "2026-12-19T10:00:00Z" },
    "claude",
  );
  const turn1 = emit(
    { hook_event_name: "Stop", session_id: "p-1", ts: "2026-12-19T10:01:00Z" },
    "claude",
  );
  const subStop = emit(
    {
      hook_event_name: "SubagentStop",
      session_id: "p-1",
      agent_id: "child-1",
      ts: "2026-12-19T10:02:00Z",
    },
    "claude",
  );
  const turn2 = emit(
    { hook_event_name: "Stop", session_id: "p-1", ts: "2026-12-19T10:03:00Z" },
    "claude",
  );

  const mid = projectLifecycle([start, turn1, subStop, turn2]);
  assert.equal(mid.session_count, 1);
  assert.equal(mid.turn_stop_count, 2);
  assert.equal(mid.sessions[0]?.state, "active");
  assert.equal(mid.sessions[0].last_kind, "turn.stop");
  assert.equal(mid.sessions[0].last_signature, turn2.signature);
  assert.equal(mid.sessions[0].turn_stop_count, 2);
  assert.equal(mid.sessions[0].event_count, 4);
  assert.equal(mid.latest_ts, "2026-12-19T10:03:00Z");

  const end = emit(
    { hook_event_name: "SessionEnd", session_id: "p-1", ts: "2026-12-19T10:04:00Z" },
    "claude",
  );
  const final = projectLifecycle([start, turn1, subStop, turn2, end]);
  assert.equal(final.sessions[0]?.state, "stopped");
  assert.equal(final.sessions[0].last_kind, "session.stop");
  assert.equal(final.sessions[0].event_count, 5);
});
