import assert from "node:assert/strict";
import test from "node:test";

import { isHooksEnabled, MAX_PAYLOAD_BYTES, resolveSnapshotPath } from "./lifecycle-events.ts";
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
  assert.equal(forced.ok, true);
  assert.equal(forced.event.harness, "generic");

  const codex = handleLifecycleCliInput(
    JSON.stringify({ hook_event_name: "SessionStart", session_id: "c-2", model: "gpt-5.4" }),
    ["--harness", "codex"],
    {},
  );
  assert.equal(codex.ok, true);
  assert.equal(codex.event.harness, "codex");

  const disabled = handleLifecycleCliInput(
    JSON.stringify({ event: "session.start", session_id: "c-1" }),
    ["--snapshot-path", "alt.json"],
    { AO_HOOKS: "0" },
  );
  assert.equal(disabled.ok, false);
  assert.equal(disabled.status, "disabled");
  assert.equal(disabled.fallback_path, "alt.json");

  const oversized = handleLifecycleCliInput(
    "x".repeat(MAX_PAYLOAD_BYTES + 1),
    ["--snapshot-path", "alt.json"],
    {},
  );
  assert.equal(oversized.ok, false);
  assert.equal(oversized.status, "fallback");
  assert.equal(oversized.fallback_path, "alt.json");
});
