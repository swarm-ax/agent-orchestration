import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";

import {
  assetsYaml,
  contractJson,
  makeEnv,
  NATIVE_ENTRY,
  OWN_PLAN_READY,
  SETTLED_FEED,
  t3Feed,
  writeStubSnapshot,
} from "./fixtures/stop-hook.ts";

const PRIVATE_PLAN = "synthetic-private-decision";
const PRIVATE_TRANSCRIPT = "synthetic-private-transcript";
const T3_ACTION = "action: t3_thread_send ";
const PLAN = `# Plan

## Current state

- Owner thread: t-owner-1
- Decision: ${PRIVATE_PLAN}

### Items

| ID | State | Needs owner | Threads | PR / Issue |
| --- | --- | --- | --- | --- |
| A | in progress | no | t-owner-1 | #42 |
`;

function fixture(t: TestContext, optOut = false) {
  const box = makeEnv(t, { plan: PLAN });
  const snapshot = writeStubSnapshot(
    box.dir,
    `process.stdout.write(${JSON.stringify(contractJson("t-owner-1"))});`,
  );
  const context = optOut ? "  context:\n    refresh_tokens: null\n" : "";
  writeFileSync(
    join(box.configDir, "assets.yaml"),
    `preferences:\n  supervision:\n    snapshot_command: ${JSON.stringify(snapshot)}\n${context}`,
  );
  const feed = join(box.dir, "feed.json");
  writeFileSync(feed, t3Feed("t-owner-1", SETTLED_FEED));
  const caps = join(box.stateDir, "agent-orchestration", "context-refresh");

  function run(args: string[], vars: NodeJS.ProcessEnv = {}, payload?: object) {
    const env = {
      PATH: process.env.PATH,
      HOME: box.dir,
      XDG_STATE_HOME: box.stateDir,
      T3CODE_THREAD_ID: "t-owner-1",
      AO_ENGINE: "ts",
      AO_CONTEXT_AUTO_REFRESH: "on",
      AO_CONTEXT_OWNER_STREAM: feed,
      ...vars,
    };
    const result = spawnSync(process.execPath, [NATIVE_ENTRY, ...args], {
      cwd: box.dir,
      env,
      input: payload === undefined ? "" : JSON.stringify(payload),
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal((result.stdout + result.stderr).includes("synthetic-private-"), false);
    return result;
  }

  return {
    ...box,
    caps,
    run,
    markers: () => (existsSync(caps) ? readdirSync(caps).map((name) => join(caps, name)) : []),
  };
}

function overBudgetTranscript(path: string) {
  const history = { type: "user", text: PRIVATE_TRANSCRIPT + "x".repeat(300 * 1024) };
  const tail = {
    type: "assistant",
    requestId: "one",
    message: { usage: { input_tokens: 150_000 } },
  };
  writeFileSync(path, JSON.stringify(history) + "\n" + JSON.stringify(tail) + "\n");
}

void test("hook stop publishes one complete private capsule per fresh transcript", (t) => {
  const box = fixture(t);
  for (const name of ["session-1.jsonl", "session-2.jsonl"]) {
    const transcript = join(box.dir, name);
    overBudgetTranscript(transcript);
    assert.ok(statSync(transcript).size > 256 * 1024);
    const payload = { transcript_path: transcript, freshContext: true };
    const result = box.run(["hook", "stop"], {}, payload);
    const decision = JSON.parse(result.stdout) as { decision: string; reason: string };
    assert.equal(result.stderr, "");
    assert.equal(decision.decision, "block");
    assert.ok(decision.reason.startsWith(T3_ACTION));
    assert.ok(decision.reason.includes('"freshContext":true'));
    const marker = box.markers().find((path) => decision.reason.includes(path));
    assert.ok(marker !== undefined);
    assert.ok(marker.endsWith(".json"));
    assert.equal(statSync(marker).mode & 0o777, 0o600);
    const capsule = JSON.parse(readFileSync(marker, "utf8")) as {
      refresh: boolean;
      reason: string;
      plans: unknown;
    };
    assert.equal(capsule.refresh, true);
    assert.equal(capsule.reason, "threshold_reached");
    assert.deepEqual(capsule.plans, [{ path: join(box.plansDir, "p-one.md"), text: PLAN }]);
    assert.equal(box.run(["hook", "stop"], {}, payload).stdout, "{}\n");
  }
  assert.equal(box.markers().length, 2);
});

void test("hook stop requests no refresh when the T3 thread ID is blank", (t) => {
  const box = fixture(t);
  const result = box.run(
    ["hook", "stop"],
    { T3CODE_THREAD_ID: " \t " },
    { session_id: "t-owner-1", harness_warning: true },
  );
  assert.equal(result.stdout, "{}\n");
  assert.ok(result.stderr.startsWith("action: set T3CODE_THREAD_ID"));
  assert.deepEqual(box.markers(), []);
});

void test("hook stop reports a capsule write failure without disclosing input", (t) => {
  const box = fixture(t);
  rmdirSync(box.stateDir);
  writeFileSync(box.stateDir, PRIVATE_TRANSCRIPT);
  const result = box.run(["hook", "stop"], {}, { harness_warning: true });
  assert.equal(result.stdout, "{}\n");
  assert.ok(result.stderr.startsWith("action: check context preferences "));
  assert.deepEqual(box.markers(), []);
});

const BOARD_SIGNALS = { AO_CONTEXT_TOKENS: "200000", AO_CONTEXT_PROVIDER: "claude" };

void test("only the local board refreshes from environment tokens without a call count", (t) => {
  const box = fixture(t);
  const target = join(box.dir, "published.json");
  const published = box.run(["board", "--publish", target], BOARD_SIGNALS);
  const output = published.stdout + published.stderr + readFileSync(target, "utf8");
  assert.equal(output.includes("context-refresh"), false);
  assert.equal(output.includes(T3_ACTION), false);
  assert.deepEqual(box.markers(), []);

  const local = box.run(["board"], BOARD_SIGNALS);
  assert.ok(
    local.stdout.split("\n").some((line) => line.startsWith(T3_ACTION)),
    local.stdout,
  );
  const [marker] = box.markers();
  assert.ok(marker !== undefined && local.stdout.includes(marker));
  assert.equal(statSync(marker).mode & 0o777, 0o600);
  assert.equal(box.run(["board"], BOARD_SIGNALS).stdout.includes(T3_ACTION), false);
});

void test("board respects refresh opt-out until the harness warns", (t) => {
  const box = fixture(t, true);
  assert.equal(box.run(["board"], BOARD_SIGNALS).stdout.includes(T3_ACTION), false);
  assert.deepEqual(box.markers(), []);

  const warned = box.run(["board"], { ...BOARD_SIGNALS, AO_CONTEXT_WARNING: "1" });
  assert.ok(
    warned.stdout.split("\n").some((line) => line.startsWith(T3_ACTION)),
    warned.stdout,
  );
  const [marker] = box.markers();
  assert.ok(marker !== undefined);
  const capsule = JSON.parse(readFileSync(marker, "utf8")) as { reason: string };
  assert.equal(capsule.reason, "harness_warning");
});

const OFF_VALUES = [undefined, "off"];

void test("board requests no refresh unless opted in", (t) => {
  const box = fixture(t);
  for (const value of OFF_VALUES) {
    const vars = {
      ...BOARD_SIGNALS,
      AO_CONTEXT_TOKENS: "500000",
      AO_CONTEXT_WARNING: "1",
      AO_CONTEXT_AUTO_REFRESH: value,
    };
    const result = box.run(["board"], vars);
    assert.equal((result.stdout + result.stderr).includes("context"), false, result.stdout);
  }
  assert.equal(existsSync(box.caps), false);
});

void test("hook stop keeps the ready-work alert and requests no refresh unless opted in", (t) => {
  for (const value of OFF_VALUES) {
    const box = fixture(t);
    const snapshot = writeStubSnapshot(
      box.dir,
      `process.stdout.write(${JSON.stringify(contractJson("t-owner-1"))});`,
    );
    writeFileSync(join(box.configDir, "assets.yaml"), assetsYaml(box.plansDir, snapshot));
    writeFileSync(join(box.plansDir, "p-one.md"), OWN_PLAN_READY);
    const transcript = join(box.dir, "session.jsonl");
    overBudgetTranscript(transcript);

    const result = box.run(
      ["hook", "stop"],
      { AO_CONTEXT_AUTO_REFRESH: value },
      { transcript_path: transcript, harness_warning: true },
    );
    assert.deepEqual(JSON.parse(result.stdout), {
      decision: "block",
      reason: "Ready work remains: I2. Continue with it before waiting.",
    });
    assert.equal(result.stderr, "");
    assert.equal(existsSync(box.caps), false);
  }
});
