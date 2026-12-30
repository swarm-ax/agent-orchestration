import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { contextSignals, prepareContextRefresh } from "./context-refresh.ts";
import { SETTLED_FEED, t3Feed } from "./fixtures/stop-hook.ts";

const PLAN = `# Plan

## Current state

- Owner thread: t-owner
- Decision: synthetic-private-decision

### Items

| ID | State | Needs owner | Threads | PR / Issue |
| --- | --- | --- | --- | --- |
| A | in progress | yes: choose the next lane | child-a | #42 |
| B | pending | no | | |
`;
const NOW = "2026-12-30T12:00:00Z";
const T3_ACTION = "action: t3_thread_send ";

function fixture(t: TestContext, assets?: string) {
  const home = mkdtempSync(join(tmpdir(), "ao-context-refresh-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plans = join(home, "plans");
  const file = join(plans, "plan.md");
  const state = join(home, "state");
  const caps = join(state, "agent-orchestration", "context-refresh");
  const assetsPath = join(home, "assets.yaml");
  mkdirSync(plans);
  writeFileSync(file, PLAN);
  const feed = join(home, "feed.json");
  writeFileSync(feed, t3Feed("t-owner", SETTLED_FEED));
  if (assets !== undefined) writeFileSync(assetsPath, assets);

  return {
    home,
    file,
    caps,
    prepare: (
      payload = {},
      vars: NodeJS.ProcessEnv = {},
      owned = [file],
      ...liveCheck: [(() => string | undefined) | undefined] | []
    ) => {
      const env = {
        AO_CONTEXT_AUTO_REFRESH: "on",
        AO_CONTEXT_OWNER_STREAM: feed,
        ...vars,
        HOME: home,
        XDG_STATE_HOME: state,
      };
      return prepareContextRefresh(
        { assetsPath, cwd: home, home, env },
        contextSignals(env, { session_id: "t-owner", ...payload }, "claude"),
        () => owned,
        NOW,
        liveCheck.length === 0 ? () => undefined : liveCheck[0],
      );
    },
    markers: () => readdirSync(caps).map((name) => join(caps, name)),
  };
}

function readCapsule(box: ReturnType<typeof fixture>, reason: string) {
  const paths = box.markers();
  assert.equal(paths.length, 1);
  const [marker] = paths;
  assert.ok(marker !== undefined);
  assert.equal(statSync(marker).mode & 0o777, 0o600);
  const { owner_stream: ownerStream, ...decoded } = JSON.parse(readFileSync(marker, "utf8")) as {
    owner_stream: string;
  };
  assert.match(ownerStream, pythonRegex("completeness: complete\\nauthorship: verified"));
  assert.match(ownerStream, pythonRegex("synthetic-private-order"));
  assert.deepEqual(decoded, {
    refresh: true,
    reason,
    at: NOW,
    thread: "t-owner",
    run_id: null,
    plans: [{ path: box.file, text: PLAN }],
  });
  return marker;
}

const claudeCalls = (count: number): string =>
  Array.from({ length: count }, (_, id) =>
    JSON.stringify({
      type: "assistant",
      requestId: String(id),
      message: { usage: { input_tokens: 160_000 } },
    }),
  ).join("\n") + "\n";

void test("refresh stays off unless AO_CONTEXT_AUTO_REFRESH is exactly on", (t) => {
  const box = fixture(t);
  const signals = [
    { context_tokens: 360_000 },
    { turns_since_refresh: 99 },
    { bytes_since_refresh: 999_999 },
    { harness_warning: true },
  ];
  for (const value of [undefined, "", "off", "0", "false", "ON", "1"]) {
    for (const payload of signals) {
      const refresh = box.prepare(payload, { AO_CONTEXT_AUTO_REFRESH: value });
      assert.equal(refresh, undefined, `${value} ${JSON.stringify(payload)}`);
    }
  }
  assert.equal(existsSync(join(box.home, "state")), false);
  assert.equal(box.prepare({ harness_warning: true })?.prepared, true);
});

void test("a truncated Claude tail refreshes when the call count is unknown", (t) => {
  const box = fixture(t);
  const transcript = join(box.home, "large.jsonl");
  const history = JSON.stringify({ type: "user", text: "x".repeat(340 * 1024) });
  writeFileSync(transcript, history + "\n" + claudeCalls(1));

  const refresh = box.prepare({ transcript_path: transcript });
  assert.equal(refresh?.prepared, true);
  const marker = readCapsule(box, "threshold_reached");
  assert.ok(refresh.action.includes(marker));
  assert.equal(refresh.action.includes("synthetic-private-decision"), false);
  assert.equal(box.prepare({ transcript_path: transcript }), undefined);
});

void test("environment tokens refresh without an environment call count", (t) => {
  const box = fixture(t);
  const vars = { AO_CONTEXT_TOKENS: "200000" };

  assert.equal(box.prepare({}, { ...vars, AO_CONTEXT_CALLS: "0" }), undefined);
  assert.equal(box.prepare({}, vars)?.prepared, true);
  readCapsule(box, "threshold_reached");
});

void test("each fresh transcript on the same T3 thread publishes once at offset zero", (t) => {
  const box = fixture(t);
  const vars = { T3CODE_THREAD_ID: "t-owner" };
  for (const name of ["session-1.jsonl", "session-2.jsonl"]) {
    const transcript = join(box.home, name);
    writeFileSync(transcript, claudeCalls(25));
    const payload = { transcript_path: transcript };

    const refresh = box.prepare(payload, vars);
    assert.equal(refresh?.prepared, true);
    assert.ok(refresh.action.startsWith(T3_ACTION));
    assert.ok(refresh.action.includes('"freshContext":true'));
    assert.equal(box.prepare(payload, vars), undefined);
  }
  assert.equal(box.markers().length, 2);
});

void test("the compaction boundary rearms refresh and enforces known call counts", (t) => {
  const box = fixture(t);
  const transcript = join(box.home, "session.jsonl");
  const calls = claudeCalls(25);
  const payload = { transcript_path: transcript };
  writeFileSync(transcript, calls);
  assert.equal(box.prepare(payload)?.prepared, true);

  const compacted = calls + '{"type":"system","subtype":"compact_boundary"}\n';
  writeFileSync(transcript, compacted);
  assert.equal(box.prepare({ ...payload, context_tokens: 160_000 })?.prepared, false);
  assert.equal(box.markers().length, 1);
  writeFileSync(transcript, compacted + claudeCalls(24));
  assert.equal(box.prepare(payload), undefined);
  writeFileSync(transcript, compacted + calls);
  assert.equal(box.prepare(payload)?.prepared, true);
  assert.equal(box.prepare(payload), undefined);
  assert.equal(box.markers().length, 2);
});

void test("a configured window fraction and implicit-cache hysteresis apply together", (t) => {
  const box = fixture(
    t,
    "preferences:\n  context:\n    refresh_percent: 25\n    min_calls_implicit_cache: 3\n",
  );
  const vars = { AO_CONTEXT_PROVIDER: "custom-provider", AO_CONTEXT_WINDOW: "200000" };

  assert.equal(box.prepare({ context_tokens: 49_999, calls_since_refresh: 3 }, vars), undefined);
  assert.equal(box.prepare({ context_tokens: 50_000, calls_since_refresh: 2 }, vars), undefined);
  assert.equal(
    box.prepare({ context_tokens: 50_000, calls_since_refresh: 3 }, vars)?.prepared,
    true,
  );
  readCapsule(box, "threshold_reached");
});

void test("null opts out of token and fallback refresh until the harness warns", (t) => {
  const box = fixture(t, "preferences:\n  context:\n    refresh_tokens: null\n");
  assert.equal(box.prepare({ context_tokens: 500_000, calls_since_refresh: 100 }), undefined);
  assert.equal(box.prepare({ turns_since_refresh: 100 }), undefined);
  assert.equal(existsSync(box.caps), false);

  const warning = { context_tokens: 1, calls_since_refresh: 0, harness_warning: true };
  assert.equal(box.prepare(warning)?.prepared, true);
  readCapsule(box, "harness_warning");
});

void test("configured fallback thresholds apply without token telemetry", (t) => {
  const box = fixture(
    t,
    "preferences:\n  context:\n    fallback_turns: 2\n    fallback_bytes: 100\n",
  );
  assert.equal(box.prepare({ turns_since_refresh: 1, bytes_since_refresh: 99 }), undefined);
  assert.equal(box.prepare({ turns_since_refresh: 2 })?.prepared, true);
  readCapsule(box, "fallback_turns");
  assert.equal(box.prepare({ bytes_since_refresh: 100, context_epoch: "another" })?.prepared, true);
  assert.equal(box.markers().length, 2);
});

void test("without a verifiable T3 thread the default live check refuses", (t) => {
  const box = fixture(t);
  const vars = { T3CODE_THREAD_ID: " \t ", CODEX_THREAD_ID: "t-owner" };
  const refresh = box.prepare({ reserve_warning: true }, vars, [box.file], undefined);
  assert.equal(refresh?.prepared, false);
  assert.ok(refresh.action.startsWith("action: set T3CODE_THREAD_ID"));
  assert.equal(existsSync(box.caps), false);
});

void test("refresh_percent cannot raise the threshold above the default token cap", (t) => {
  for (const [window, threshold] of [
    [1_000_000, 150_000],
    [200_000, 150_000],
    [100_000, 75_000],
  ] as const) {
    const box = fixture(t, "preferences:\n  context:\n    refresh_percent: 75\n");
    const vars = { AO_CONTEXT_WINDOW: String(window) };
    assert.equal(box.prepare({ context_tokens: threshold - 1 }, vars), undefined);
    assert.equal(box.prepare({ context_tokens: threshold }, vars)?.prepared, true);
  }
});

void test("an oversize plan reports the capsule size limit and leaves the epoch retryable", (t) => {
  const box = fixture(t);
  const oversize = join(box.home, "z-plan.md");
  writeFileSync(oversize, PLAN + "\n## Notes\n\n" + "x".repeat(40 * 1024) + "\n");
  const warning = { compaction_warning: true };
  const refresh = box.prepare(warning, {}, [box.file, oversize]);
  assert.equal(refresh?.prepared, false);
  assert.ok(refresh.action.startsWith("action: "));
  assert.ok(refresh.action.includes("40 KiB capsule limit"));
  assert.equal(refresh.action.includes("orch plan-check"), false);
  assert.equal(refresh.action.includes("synthetic-private-decision"), false);
  assert.equal(existsSync(box.caps), false);

  assert.equal(box.prepare(warning)?.prepared, true);
  readCapsule(box, "harness_warning");
});

void test("symlink and invalid plans cannot publish or disclose plan content", (t) => {
  const box = fixture(t);
  const symlink = join(box.home, "link.md");
  symlinkSync(box.file, symlink);
  const warning = { compaction_warning: true };
  const rejected = box.prepare(warning, {}, [symlink]);
  assert.equal(rejected?.prepared, false);
  assert.equal(existsSync(box.caps), false);

  writeFileSync(box.file, PLAN.replace("yes: choose the next lane", "synthetic-private-invalid"));
  const invalid = box.prepare(warning);
  assert.equal(invalid?.prepared, false);
  assert.ok(invalid.action.startsWith("action: run orch plan-check"));
  assert.equal(invalid.action.includes("synthetic-private"), false);
  assert.equal(existsSync(box.caps), false);
});
