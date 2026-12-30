import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { evaluateContextBudget } from "../context-budget/entry.ts";
import { pythonRegex } from "../parity/regex.ts";

const native = join(import.meta.dirname, "..", "native.ts");
const plan = `# Plan

## Current state

- Owner thread: t-owner
- Decisions: retain the current lane
- Worktree: /work/lane

<!-- orch:paused {"item B":"owner pause"} -->

### Items

| ID | State | Needs owner | Threads | PR / Issue |
| --- | --- | --- | --- | --- |
| A | in progress | yes: choose the next lane | child-a | #42 |
| B | pending | no | | |
`;

function fixture(t: TestContext, assets?: string) {
  const home = mkdtempSync(join(tmpdir(), "ao-context-refresh-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, ".config", "agent-orchestration");
  const plans = join(config, "plans");
  const file = join(plans, "test.md");
  const state = join(home, "state");
  const capsuleDir = join(state, "agent-orchestration", "context-refresh");
  mkdirSync(plans, { recursive: true });
  writeFileSync(file, plan);
  if (assets !== undefined) writeFileSync(join(config, "assets.yaml"), assets);
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    XDG_STATE_HOME: state,
    T3CODE_THREAD_ID: "t-owner",
  };
  const run = (args: string[], vars = {}, payload = {}) => {
    const result = spawnSync(process.execPath, [native, ...args], {
      cwd: home,
      env: { ...env, ...vars },
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  return {
    home,
    file,
    capsuleDir,
    stop: (payload = {}, vars = {}) => run(["hook", "stop"], vars, payload).stdout,
    stopWarning: (payload = {}) => run(["hook", "stop"], {}, payload).stderr,
    board: (vars = {}) => run(["board"], { AO_ENGINE: "ts", ...vars }).stdout,
    marker: () => {
      const files = readdirSync(capsuleDir);
      assert.equal(files.length, 1);
      const marker = join(capsuleDir, files[0] ?? "");
      assert.equal(statSync(marker).mode & 0o777, 0o600);
      return JSON.parse(readFileSync(marker, "utf8")) as unknown;
    },
  };
}

void test("Stop keeps below threshold, waits for Claude hysteresis, and publishes one complete capsule", (t) => {
  const box = fixture(t);
  assert.equal(evaluateContextBudget({ contextTokens: 149_999 }).reason, "below_threshold");
  assert.equal(
    evaluateContextBudget({ provider: "claude", contextTokens: 150_000, callsSinceRefresh: 24 })
      .reason,
    "hysteresis_wait",
  );
  assert.equal(box.stop({ context_tokens: 149_999, calls_since_refresh: 25 }), "{}\n");
  assert.equal(box.stop({ context_tokens: 150_000, calls_since_refresh: 24 }), "{}\n");
  assert.equal(existsSync(box.capsuleDir), false);

  const payload = { context_tokens: 150_000, calls_since_refresh: 25, run_id: "last-turn" };
  const output = box.stop(payload);
  assert.match(output, pythonRegex("action: t3_thread_send"));
  assert.doesNotMatch(
    output,
    pythonRegex("retain the current lane|choose the next lane|owner pause"),
  );
  assert.equal(box.stop(payload), "{}\n");
  const record = box.marker();
  assert.equal(typeof record, "object");
  assert.match(JSON.stringify(record), pythonRegex('"refresh":true,"reason":"threshold_reached"'));
  assert.match(JSON.stringify(record), pythonRegex('"run_id":"last-turn"'));
  assert.match(
    JSON.stringify(record),
    pythonRegex("retain the current lane.*owner pause.*choose the next lane"),
  );
});

void test("local board refreshes at the implicit-cache minimum and shares its marker with Stop", (t) => {
  const box = fixture(t);
  const vars = {
    AO_CONTEXT_TOKENS: "100000",
    AO_CONTEXT_WINDOW: "200000",
    AO_CONTEXT_PROVIDER: "codex",
  };
  assert.doesNotMatch(
    box.board({ ...vars, AO_CONTEXT_CALLS: "9" }),
    pythonRegex("action: t3_thread_send"),
  );
  assert.match(
    box.board({ ...vars, AO_CONTEXT_CALLS: "10" }),
    pythonRegex("^action: t3_thread_send", "m"),
  );
  assert.equal(box.stop({ compaction_warning: true }), "{}\n");
  box.marker();
  assert.match(
    box.stop({ compaction_warning: true, context_epoch: "fresh-generation" }),
    pythonRegex("action: t3_thread_send"),
  );
  assert.equal(readdirSync(box.capsuleDir).length, 2);
});

void test("null opt-out keeps context until a harness warning, including with low tokens and no calls", (t) => {
  const box = fixture(t, "preferences:\n  context:\n    refresh_tokens: null\n");
  assert.equal(box.stop({ context_tokens: 500_000, calls_since_refresh: 100 }), "{}\n");
  assert.equal(box.stop({ turns_since_refresh: 100 }), "{}\n");
  assert.match(
    box.stop({ context_tokens: 1, calls_since_refresh: 0, reserve_warning: true }),
    pythonRegex("action: t3_thread_send"),
  );
  assert.match(JSON.stringify(box.marker()), pythonRegex('"reason":"harness_warning"'));
});

void test("a normal harness warning bypasses low tokens and hysteresis", (t) => {
  const box = fixture(t);
  assert.match(
    box.stop({ context_tokens: 1, calls_since_refresh: 0, harness_warning: true }),
    pythonRegex("action: t3_thread_send"),
  );
  assert.match(JSON.stringify(box.marker()), pythonRegex('"reason":"harness_warning"'));
});

void test("fallbackTurns uses its configured threshold without token telemetry", (t) => {
  const box = fixture(t, "preferences:\n  context:\n    fallback_turns: 2\n");
  assert.equal(box.stop({ turns_since_refresh: 1 }), "{}\n");
  assert.match(box.stop({ turns_since_refresh: 2 }), pythonRegex("action: t3_thread_send"));
  assert.match(JSON.stringify(box.marker()), pythonRegex('"reason":"fallback_turns"'));
});

void test("fallbackBytes reads only the tail and leaves the transcript unchanged", (t) => {
  const box = fixture(t);
  const transcript = join(box.home, "session.jsonl");
  const data = "x".repeat(600_000);
  writeFileSync(transcript, data);
  assert.equal(box.stop({ transcript_path: transcript }), "{}\n");
  assert.match(box.stopWarning({ transcript_path: transcript }), pythonRegex("^action: ", "m"));
  assert.match(
    box.stop({ transcript_path: transcript, bytes_since_refresh: 600_000 }),
    pythonRegex("action: t3_thread_send"),
  );
  assert.equal(readFileSync(transcript, "utf8"), data);
  assert.match(JSON.stringify(box.marker()), pythonRegex('"reason":"fallback_bytes"'));
});

void test("a failed plan-check preserves the epoch for retry", (t) => {
  const box = fixture(t);
  writeFileSync(box.file, plan.replace("yes: choose the next lane", "unresolved"));
  assert.match(
    box.stopWarning({ compaction_warning: true }),
    pythonRegex("action: run orch plan-check"),
  );
  assert.equal(existsSync(box.capsuleDir), false);
  writeFileSync(box.file, plan);
  assert.match(box.stop({ compaction_warning: true }), pythonRegex("action: t3_thread_send"));
  box.marker();
});

const claudeCalls = (count: number): string =>
  Array.from({ length: count }, (_, id) =>
    JSON.stringify({
      type: "assistant",
      requestId: String(id),
      message: { usage: { input_tokens: 160_000 } },
    }),
  ).join("\n") + "\n";

void test("a transcript boundary rearms refresh without counting the previous epoch's calls", (t) => {
  const box = fixture(t);
  const transcript = join(box.home, "session.jsonl");
  const calls = claudeCalls(25);
  writeFileSync(transcript, calls);
  assert.match(box.stop({ transcript_path: transcript }), pythonRegex("action: t3_thread_send"));
  const boundary = '{"type":"system","subtype":"compact_boundary"}\n';
  writeFileSync(transcript, calls + boundary + calls.slice(0, calls.indexOf("\n") + 1));
  assert.equal(box.stop({ transcript_path: transcript }), "{}\n");
  writeFileSync(transcript, calls + boundary + calls);
  assert.match(box.stop({ transcript_path: transcript }), pythonRegex("action: t3_thread_send"));
  assert.equal(box.stop({ transcript_path: transcript }), "{}\n");
  assert.equal(readdirSync(box.capsuleDir).length, 2);
});

void test("a blank T3 thread ID uses the Codex refresh action", (t) => {
  const box = fixture(t);
  const output = box.stop(
    { compaction_warning: true },
    {
      T3CODE_THREAD_ID: "",
      CODEX_THREAD_ID: "t-owner",
    },
  );
  assert.doesNotMatch(output, pythonRegex("action: t3_thread_send"));
  assert.match(output, pythonRegex("action: use the harness context reset"));
  box.marker();
});

void test("oversize plans report the capsule size limit without publishing a partial capsule", (t) => {
  const box = fixture(t);
  writeFileSync(box.file, plan + "\n## Notes\n\n" + "x".repeat(40 * 1024) + "\n");
  const warning = box.stopWarning({ compaction_warning: true });
  assert.doesNotMatch(warning, pythonRegex("run orch plan-check --multi-item"));
  assert.match(warning, pythonRegex("^action: .*40 KiB.*capsule", "m"));
  assert.equal(existsSync(box.capsuleDir), false);
});

void test("Stop refreshes a large transcript whose tail cannot establish the call count", (t) => {
  const box = fixture(t);
  const transcript = join(box.home, "large.jsonl");
  const history = JSON.stringify({ type: "user", text: "x".repeat(340 * 1024) });
  writeFileSync(transcript, history + "\n" + claudeCalls(1));

  assert.match(box.stop({ transcript_path: transcript }), pythonRegex("action: t3_thread_send"));
  assert.match(JSON.stringify(box.marker()), pythonRegex('"reason":"threshold_reached"'));
});

void test("board refreshes from environment token telemetry without a call count", (t) => {
  const box = fixture(t);
  const output = box.board({ AO_CONTEXT_TOKENS: "200000", AO_CONTEXT_PROVIDER: "claude" });

  assert.match(output, pythonRegex("^action: t3_thread_send", "m"));
  assert.match(JSON.stringify(box.marker()), pythonRegex('"reason":"threshold_reached"'));
});

void test("a new transcript refreshes independently on the same thread", (t) => {
  const box = fixture(t);
  for (const name of ["session-1.jsonl", "session-2.jsonl"]) {
    const transcript = join(box.home, name);
    writeFileSync(transcript, claudeCalls(25));
    assert.match(box.stop({ transcript_path: transcript }), pythonRegex("action: t3_thread_send"));
    assert.equal(box.stop({ transcript_path: transcript }), "{}\n");
  }
  assert.equal(readdirSync(box.capsuleDir).length, 2);
});
