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
  const smuggledRawReason = { ...valid.event, reason: "open '/opt/private/secret.env'" };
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
      JSON.stringify(smuggledRawReason),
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

void test("project CLI round-trips BOM-prefixed and long reasons idempotently across harnesses", () => {
  const bomAndLong = `\ufeff${"a".repeat(245)}See output details /tmp/Customer A/package.json`;

  const claude = receiveLifecycleHook(
    {
      hook_event_name: "PostToolUseFailure",
      session_id: "trunc-claude",
      tool_name: "Bash",
      error: bomAndLong,
    },
    {},
  );
  const codex = receiveLifecycleHook(
    {
      hook_event_name: "PostToolUseFailure",
      session_id: "trunc-codex",
      tool_name: "shell",
      error: bomAndLong,
    },
    {},
    { harness: "codex" },
  );
  assert.equal(claude.ok, true);
  assert.equal(codex.ok, true);
  assert.equal("reason" in claude.event, false);
  assert.equal(JSON.stringify(claude).includes("Customer"), false);
  assert.equal(JSON.stringify(claude).includes("\ufeff"), false);

  for (const lines of [
    [JSON.stringify(claude), JSON.stringify(codex)],
    [JSON.stringify(claude.event), JSON.stringify(codex.event)],
  ]) {
    const projected = handleLifecycleCliInput(lines.join("\n"), ["--project"], {});
    assert.equal("session_count" in projected && projected.event_count, 2);
    if ("session_count" in projected) {
      assert.equal(projected.dropped_rows, 0);
      assert.deepEqual(
        projected.sessions.map((s) => [s.harness, s.session_id, s.failure_count]),
        [
          ["claude", "trunc-claude", 1],
          ["codex", "trunc-codex", 1],
        ],
      );
    }
  }
});

void test("project CLI accepts raw hooks with schema/status metadata and drops incomplete normalized rows", () => {
  const versionedRaw = handleLifecycleCliInput(
    [
      JSON.stringify({ event: "session.start", session_id: "build-514" }),
      JSON.stringify({
        schema: 1,
        event: "session.stop",
        session_id: "build-514",
        status: "done",
      }),
    ].join("\n"),
    ["--project"],
    {},
  );
  assert.equal("session_count" in versionedRaw && versionedRaw.event_count, 2);
  if ("session_count" in versionedRaw) {
    assert.equal(versionedRaw.dropped_rows, 0);
    assert.equal(versionedRaw.session_count, 1);
    assert.equal(versionedRaw.sessions[0]?.session_id, "build-514");
    assert.equal(versionedRaw.sessions[0].state, "stopped");
  }

  const valid = receiveLifecycleHook({ hook_event_name: "SessionStart", session_id: "inc-1" }, {});
  assert.equal(valid.ok, true);
  const { signature: _sig, ...withoutSignature } = valid.event;
  const { harness: _har, ...withoutHarness } = valid.event;
  const staleSig = { ...valid.event, reason_category: "timeout", reason_hash: "0123456789abcdef" };

  const projected = handleLifecycleCliInput(
    [
      JSON.stringify(valid.event),
      JSON.stringify(withoutSignature),
      JSON.stringify(withoutHarness),
      JSON.stringify(staleSig),
    ].join("\n"),
    ["--project"],
    {},
  );
  assert.equal("session_count" in projected && projected.event_count, 1);
  if ("session_count" in projected) {
    assert.equal(projected.session_count, 1);
    assert.equal(projected.dropped_rows, 3);
    assert.equal(projected.sessions[0]?.harness, "claude");
  }
});
