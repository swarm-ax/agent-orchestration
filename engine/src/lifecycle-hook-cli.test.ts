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

void test("project CLI keeps harness on emitted envelopes and drops tampered or fallback rows", () => {
  const valid = receiveLifecycleHook(
    { hook_event_name: "SessionStart", session_id: "rt-1", model: "sonnet" },
    {},
  );
  assert.equal(valid.ok, true);
  const tamperedReason = { ...valid.event, reason: "open '/opt/private/secret.env'" };
  const tamperedTool = { ...valid.event, tool: "ghp_1234567890abcdefghijklmnop" };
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
      JSON.stringify(valid),
      JSON.stringify(tamperedReason),
      JSON.stringify(tamperedTool),
      JSON.stringify(fallbackEnvelope),
    ].join("\n"),
    ["--project"],
    {},
  );
  assert.equal("session_count" in projected && projected.event_count, 1);
  if ("session_count" in projected) {
    assert.equal(projected.dropped_rows, 3);
    assert.equal(projected.sessions[0]?.harness, "claude");
  }
});
