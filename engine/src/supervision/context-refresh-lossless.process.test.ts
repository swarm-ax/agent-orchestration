import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import {
  assetsYaml,
  assistantMessage,
  contractJson,
  makeEnv,
  NATIVE_ENTRY,
  ownerMessage,
  SETTLED_FEED,
  t3Feed,
  writeStubSnapshot,
} from "./fixtures/stop-hook.ts";

const THREAD = "t-owner-1";
const PLAN = `# Plan

## Current state

- Owner thread: ${THREAD}

### Items

| ID | State | Needs owner | Threads | PR / Issue |
| --- | --- | --- | --- | --- |
| A | blocked: synthetic | no | | #42 |
`;
const INTENTS = ["steer", "queued_turn", "promoted_queued_to_steer"];
const MID_TURN = INTENTS.map((inputIntent) =>
  ownerMessage(`synthetic order via ${inputIntent}`, { inputIntent }),
);

type Setup = {
  row?: Record<string, unknown>;
  snapshot?: string;
  feed?: string | null;
  env?: NodeJS.ProcessEnv;
};

function hook(t: TestContext, setup: Setup = {}) {
  const box = makeEnv(t, { plan: PLAN });
  const script = setup.snapshot ?? contractJson(THREAD, setup.row);
  const snapshot = writeStubSnapshot(box.dir, `process.stdout.write(${JSON.stringify(script)});`);
  writeFileSync(join(box.configDir, "assets.yaml"), assetsYaml(box.plansDir, snapshot));
  const feed = join(box.dir, "feed.json");
  if (setup.feed !== null)
    writeFileSync(
      feed,
      setup.feed ?? t3Feed(THREAD, [...MID_TURN, assistantMessage("handled them")]),
    );
  const caps = join(box.stateDir, "agent-orchestration", "context-refresh");
  const run = () => {
    const result = spawnSync(process.execPath, [NATIVE_ENTRY, "hook", "stop"], {
      cwd: box.dir,
      env: {
        ...box.env,
        AO_ENGINE: "ts",
        AO_CONTEXT_AUTO_REFRESH: "on",
        ...(setup.feed === null ? {} : { AO_CONTEXT_OWNER_STREAM: feed }),
        ...setup.env,
      },
      input: JSON.stringify({ harness_warning: true }),
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.includes("CANARY_SECRET"), false);
    assert.equal(result.stdout.includes("synthetic order"), false);
    return result;
  };
  const markers = () => (existsSync(caps) ? readdirSync(caps).map((n) => join(caps, n)) : []);
  return { run, markers, feed, dir: box.dir };
}

function refused(box: ReturnType<typeof hook>, reason: RegExp) {
  const result = box.run();
  assert.equal(result.stdout.includes("t3_thread_send"), false, result.stdout);
  assert.match(result.stderr, pythonRegex("^action: "));
  assert.match(result.stderr, reason);
  assert.deepEqual(box.markers(), []);
}

function capsuleStream(box: ReturnType<typeof hook>): string {
  const { reason } = JSON.parse(box.run().stdout) as { reason: string };
  assert.ok(reason.startsWith("action: t3_thread_send "));
  const [marker] = box.markers();
  assert.ok(marker !== undefined && reason.includes(marker));
  return (JSON.parse(readFileSync(marker, "utf8")) as { owner_stream: string }).owner_stream;
}

void test("mid-turn owner messages reach the fresh context capsule", (t) => {
  const standing = makeEnv(t).dir;
  const file = join(standing, "standing.md");
  writeFileSync(file, "synthetic standing order\n");
  const stream = capsuleStream(hook(t, { env: { AO_CONTEXT_STANDING_FILES: file } }));
  assert.match(stream, pythonRegex("^completeness: complete\\nauthorship: verified\\n"));
  assert.match(stream, pythonRegex("synthetic standing order"));
  for (const intent of INTENTS) assert.ok(stream.includes(`synthetic order via ${intent}`), intent);
});

void test("an owner stream over the inline limit names its private full package", (t) => {
  const long = ownerMessage("synthetic order " + "x".repeat(20_000));
  const stream = capsuleStream(
    hook(t, { feed: t3Feed(THREAD, [long, assistantMessage("handled")]) }),
  );
  const path = pythonRegex("action: Read (\\S+) and update").exec(stream)?.[1];
  assert.ok(path !== undefined && readFileSync(path, "utf8").includes("x".repeat(20_000)));
});

void test("open work or an unverified live state blocks the refresh", (t) => {
  refused(hook(t, { row: { waitingForInput: true } }), pythonRegex("open work"));
  refused(hook(t, { row: { blockedOnWait: true } }), pythonRegex("open work"));
  refused(
    hook(t, { row: { children: [{ id: "c-1", status: "running" }] } }),
    pythonRegex("open work"),
  );
  refused(
    hook(t, { row: { pendingTasks: [{ id: "m-1", kind: "command" }] } }),
    pythonRegex("open work"),
  );
  refused(hook(t, { row: { status: "queued" } }), pythonRegex("open work"));
  refused(hook(t, { snapshot: "not json" }), pythonRegex("unverified"));
  refused(hook(t, { row: { id: "another-thread" } }), pythonRegex("unverified"));
});

void test("unanswered owner messages and pending questions block the refresh", (t) => {
  const feed = (items: Record<string, unknown>[]) => ({ feed: t3Feed(THREAD, items) });
  const late = ownerMessage("synthetic order", { inputIntent: "steer" });
  refused(hook(t, feed([...SETTLED_FEED, late])), pythonRegex("unanswered"));
  const pending = { type: "user_input_request", status: "pending" };
  refused(
    hook(t, feed([...SETTLED_FEED, pending, assistantMessage("asked")])),
    pythonRegex("unanswered"),
  );
});

void test("a missing, partial or corrupt owner stream blocks the refresh", (t) => {
  refused(hook(t, { feed: null }), pythonRegex("AO_CONTEXT_OWNER_STREAM"));
  refused(
    hook(t, { env: { AO_CONTEXT_OWNER_STREAM: "absent.json" } }),
    pythonRegex("AO_CONTEXT_OWNER_STREAM"),
  );
  refused(hook(t, { feed: '{"CANARY_SECRET' }), pythonRegex("AO_CONTEXT_OWNER_STREAM"));
  const noStatus = { type: "user_input_request", text: "CANARY_SECRET" };
  refused(
    hook(t, { feed: t3Feed(THREAD, [...SETTLED_FEED, noStatus]) }),
    pythonRegex("completeness="),
  );
  const truncated = ownerMessage("CANARY_SECRET", { textTruncated: true });
  refused(
    hook(t, { feed: t3Feed(THREAD, [truncated, assistantMessage("a")]) }),
    pythonRegex("truncated=1"),
  );
  const broken = JSON.parse(t3Feed(THREAD, SETTLED_FEED)) as { items: unknown[] };
  broken.items.push("CANARY_SECRET");
  refused(hook(t, { feed: JSON.stringify(broken) }), pythonRegex("corrupt=1"));
  const raw = { type: "user", message: { role: "user", content: "CANARY_SECRET" } };
  refused(hook(t, { feed: JSON.stringify(raw) }), pythonRegex("authorship=unverified"));
  refused(
    hook(t, { feed: t3Feed("another-thread", SETTLED_FEED) }),
    pythonRegex("AO_CONTEXT_OWNER_STREAM"),
  );
  refused(
    hook(t, { env: { AO_CONTEXT_STANDING_FILES: "absent.md" } }),
    pythonRegex("STANDING_FILES"),
  );
});

void test("a stale owner stream blocks the refresh", (t) => {
  const box = hook(t);
  const old = new Date(Date.now() - 600_000);
  utimesSync(box.feed, old, old);
  refused(box, pythonRegex("fresh"));
});

void test("refresh stays quiet unless opted in", (t) => {
  for (const value of [undefined, "off"]) {
    const box = hook(t, {
      row: { waitingForInput: true },
      env: { AO_CONTEXT_AUTO_REFRESH: value },
    });
    const result = box.run();
    assert.equal(result.stdout, "{}\n");
    assert.equal(result.stderr, "");
    assert.deepEqual(box.markers(), []);
  }
});
