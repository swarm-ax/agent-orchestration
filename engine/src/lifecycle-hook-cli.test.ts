import assert from "node:assert/strict";
import test from "node:test";

import {
  isHooksEnabled,
  MAX_PAYLOAD_BYTES,
  receiveLifecycleHook,
  resolveSnapshotPath,
} from "./lifecycle-events.ts";
import { handleLifecycleCliInput } from "./lifecycle-hook-cli.ts";

const DEFAULT_SNAPSHOT_PATH = "state/lifecycle-snapshot.json";

void test("parses single-event CLI flags and respects payload limits and hook helpers", () => {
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

void test("project CLI requires explicit --input raw|normalized and fails open on missing or invalid value", () => {
  const sample = JSON.stringify({ event: "session.start", session_id: "req-1" });
  for (const argv of [
    ["--project"],
    ["--project", "--input"],
    ["--project", "--input", "auto"],
    ["--project", "--input=guess"],
    ["--input", "--project"],
    ["--harness", "--project"],
    ["--snapshot-path", "--project"],
  ]) {
    const res = handleLifecycleCliInput(sample, argv, {});
    assert.equal("ok" in res && res.ok, false);
    if ("ok" in res && !res.ok) {
      assert.equal(res.status, "fallback");
      assert.equal(res.fallback, true);
      assert.equal(res.reason.includes("--input raw|normalized"), true);
    }
  }
});

void test("project CLI --input raw handles 2000 rows, versioned schema+kind/event hooks, mixed, invalid, and empty batches", () => {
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
  const bulk = handleLifecycleCliInput(rows.join("\n"), ["--project", "--input", "raw"], {});
  assert.equal("session_count" in bulk && bulk.event_count, 2000);
  if ("session_count" in bulk) {
    assert.equal(bulk.dropped_rows, 0);
    assert.equal(bulk.sessions[0]?.state, "stopped");
  }

  // Raw hooks carrying schema/status with either kind or event succeed without schema sniffing.
  const versioned = handleLifecycleCliInput(
    [
      JSON.stringify({ event: "session.start", session_id: "build-514" }),
      JSON.stringify({
        schema: 1,
        kind: "session.stop",
        session_id: "build-514",
        status: "done",
      }),
      JSON.stringify({ event: "session.start", session_id: "build-515" }),
      JSON.stringify({
        schema: 1,
        event: "session.stop",
        session_id: "build-515",
        status: "done",
      }),
    ].join("\n"),
    ["--project", "--input=raw"],
    {},
  );
  assert.equal("session_count" in versioned && versioned.event_count, 4);
  if ("session_count" in versioned) {
    assert.equal(versioned.dropped_rows, 0);
    assert.deepEqual(
      versioned.sessions.map((s) => [s.session_id, s.state]),
      [
        ["build-514", "stopped"],
        ["build-515", "stopped"],
      ],
    );
  }

  const mixed = handleLifecycleCliInput(
    [
      JSON.stringify({ event: "session.start", session_id: "m-1" }),
      "{broken",
      JSON.stringify({ event: "session.stop", session_id: "m-1" }),
    ].join("\n"),
    ["--project", "--input", "raw"],
    {},
  );
  assert.equal("session_count" in mixed && mixed.event_count, 2);
  if ("session_count" in mixed) {
    assert.equal(mixed.dropped_rows, 1);
  }

  const allInvalid = handleLifecycleCliInput("{broken\n[]\n", ["--project", "--input", "raw"], {});
  assert.equal("ok" in allInvalid && allInvalid.ok, false);
  if ("ok" in allInvalid && !allInvalid.ok) {
    assert.equal(allInvalid.status, "fallback");
    assert.equal(allInvalid.fallback, true);
  }

  const emptyValid = handleLifecycleCliInput("\n  \n", ["--project", "--input", "raw"], {});
  assert.equal("session_count" in emptyValid && emptyValid.event_count, 0);
  if ("session_count" in emptyValid) {
    assert.equal(emptyValid.dropped_rows, 0);
  }
});

void test("project CLI --input normalized accepts envelopes/events and drops tampered, incomplete, or raw rows", () => {
  const start = receiveLifecycleHook(
    { hook_event_name: "SessionStart", session_id: "norm-1", model: "sonnet" },
    {},
  );
  const turn = receiveLifecycleHook({ hook_event_name: "Stop", session_id: "norm-1" }, {});
  const sub = receiveLifecycleHook(
    { hook_event_name: "SubagentStop", session_id: "norm-1", agent_id: "c-1" },
    {},
  );
  const codexFail = receiveLifecycleHook(
    {
      hook_event_name: "PostToolUseFailure",
      session_id: "norm-2",
      tool_name: "shell",
      error: "\ufeffnpm error path /tmp/Customer A/package.json",
    },
    {},
    { harness: "codex" },
  );
  assert.equal(start.ok && turn.ok && sub.ok && codexFail.ok, true);
  if (!start.ok || !turn.ok || !sub.ok || !codexFail.ok) return;

  const { signature: _sig, ...withoutSignature } = start.event;
  const { harness: _har, ...withoutHarness } = start.event;
  const staleSig = { ...start.event, reason_category: "timeout", reason_hash: "0123456789abcdef" };
  const smuggledReason = { ...start.event, reason: "raw error text" };
  const extraEnvelope = { ...start, extra: "unexpected" };
  const rawHook = { event: "session.stop", session_id: "norm-1" };
  const fallbackEnvelope = {
    ok: false,
    status: "fallback",
    reason: "malformed JSON payload",
    fallback: true,
    fallback_mode: "snapshot",
    fallback_path: DEFAULT_SNAPSHOT_PATH,
  };

  const projected = handleLifecycleCliInput(
    [
      JSON.stringify(start),
      JSON.stringify(turn.event),
      JSON.stringify(sub),
      JSON.stringify(codexFail.event),
      JSON.stringify(withoutSignature),
      JSON.stringify(withoutHarness),
      JSON.stringify(staleSig),
      JSON.stringify(smuggledReason),
      JSON.stringify(extraEnvelope),
      JSON.stringify(rawHook),
      JSON.stringify(fallbackEnvelope),
    ].join("\n"),
    ["--project", "--input=normalized"],
    {},
  );
  assert.equal("session_count" in projected && projected.event_count, 4);
  if ("session_count" in projected) {
    assert.equal(projected.dropped_rows, 7);
    assert.deepEqual(
      projected.sessions.map((s) => [s.harness, s.session_id, s.state, s.turn_stop_count]),
      [
        ["claude", "norm-1", "active", 1],
        ["codex", "norm-2", "active", 0],
      ],
    );
  }
});
