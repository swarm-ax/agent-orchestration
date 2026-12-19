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
  assert.equal(first.session_count, 2);
  assert.equal(first.failure_count, 2);
  assert.equal(first.friction_count, 1);
  assert.equal(first.compaction_count, 1);
  assert.equal(first.latest_ts, "2026-12-19T10:10:00Z");

  assert.deepEqual(
    first.sessions.map((s) => [
      s.session_id,
      s.state,
      s.compaction_count,
      s.failure_count,
      s.friction_count,
    ]),
    [
      ["a-sess", "active", 0, 1, 1],
      ["b-sess", "stopped", 1, 1, 0],
    ],
  );
  assert.equal(first.signatures[0]?.count, 2);
  assert.equal(first.signatures[0].kind, "tool.failure");
});
