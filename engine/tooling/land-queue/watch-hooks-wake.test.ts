import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  addWatch,
  endWatch,
  markDelivered,
  readRecords,
  tryLock,
} from "../../src/queue-watch/store.ts";
import { enqueue, HEAD, pull, queue } from "./cli-wake-fixture.ts";
import { watchHome } from "./watch-fixture.ts";

const heldState = (dir: string) => {
  const release = tryLock(join(dir, "state.lock"), 0);
  assert.ok(release);
  return release;
};
const records = (dir: string) => readRecords(dir).map(({ record }) => record);
const registration = (thread: string, head = HEAD) => ({
  repo: "o/r",
  pr: 5,
  head,
  thread,
  labels: ["land"],
  inspect: "check",
});

void test("accepted enqueue registers, preserves the wait hint, and scopes withdrawal to the caller", async (t) => {
  const { env, dir } = watchHome(t, "running");
  const q = queue({ env, pulls: [pull(5, ["land"])] });
  assert.equal(await q.run(...enqueue, "--urgent"), 0);
  assert.deepEqual(records(dir)[0]?.watch?.labels, ["land", "land-urgent"]);
  assert.equal(records(dir)[0]?.watch?.thread, env.T3CODE_THREAD_ID);
  assert.ok(!JSON.stringify(records(dir)).includes(env.GH_TOKEN));
  assert.match(q.lines.join("\n"), /next: run in background: .* wait 5 /u);
  assert.equal(await queue({ env: { ...env, T3CODE_THREAD_ID: "other" } }).run("withdraw", "5"), 0);
  assert.equal(records(dir)[0]?.watch?.thread, env.T3CODE_THREAD_ID);
  assert.equal(await q.run("withdraw", "5"), 0);
  assert.deepEqual(records(dir), []);
});

void test("a rejected enqueue with a running service records nothing", async (t) => {
  const { env, dir } = watchHome(t, "running");
  assert.equal(await queue({ env, pulls: [pull(5, [], { isDraft: true })] }).run(...enqueue), 1);
  assert.deepEqual(records(dir), []);
});

void test("B2: a status reader holding state.lock is no running service", async (t) => {
  const { env, dir } = watchHome(t, "stopped");
  const release = heldState(dir);
  t.after(release);
  const q = queue({ env });
  assert.equal(await q.run(...enqueue), 0);
  assert.equal(q.posts(), 1);
  assert.deepEqual(records(dir), []);
});

void test("a non-exclusive probe of service.lock is no running service", async (t) => {
  const { env, dir } = watchHome(t, "stopped");
  const release = tryLock(join(dir, "service.lock"), 0);
  assert.ok(release);
  t.after(release);
  assert.equal(await queue({ env }).run(...enqueue), 0);
  assert.deepEqual(records(dir), []);
});

void test("the absent or invalid marker and unknown caller do not create watch state", async (t) => {
  const absent = watchHome(t, "absent");
  assert.equal(await queue({ env: absent.env }).run(...enqueue), 0);
  assert.throws(() => readFileSync(join(absent.dir, "state.lock")), { code: "ENOENT" });
  const stopped = watchHome(t, "stopped");
  mkdirSync(join(stopped.dir, "enabled"));
  assert.equal(await queue({ env: stopped.env }).run(...enqueue), 0);
  assert.deepEqual(records(stopped.dir), []);
  const enabled = watchHome(t, "enabled");
  assert.equal(await queue({ env: { ...enabled.env, T3CODE_THREAD_ID: " " } }).run(...enqueue), 0);
  assert.deepEqual(records(enabled.dir), []);
});

void test("a stopped enabled service keeps registration even when wake fails", async (t) => {
  const { env, dir } = watchHome(t, "enabled");
  const warnings = t.mock.method(console, "error", () => {});
  assert.equal(await queue({ env, fail: "POST" }).run(...enqueue), 1);
  assert.equal(records(dir)[0]?.watch?.thread, env.T3CODE_THREAD_ID);
  assert.ok(
    warnings.mock.calls.some((call) =>
      /queue-watch.*stopped.*action:/u.test(String(call.arguments[0])),
    ),
  );
});

void test("R1: retries after wake preserve replacements and newer completed watches", async (t) => {
  for (const finish of ["active", "notice", "merged"] as const) {
    const { env, dir } = watchHome(t, "enabled");
    const release = heldState(dir);
    let expected: ReturnType<typeof records> = [];
    const q = queue({
      env,
      onWake: () => {
        release();
        const replacement = addWatch(dir, registration("thread-b", "b".repeat(40)), Date.now());
        if (finish !== "active")
          endWatch(
            dir,
            replacement,
            finish === "notice" ? { outcome: "closed", url: "" } : undefined,
            Date.now(),
          );
        expected = records(dir);
      },
    });
    assert.equal(await q.run(...enqueue), 0);
    assert.deepEqual(records(dir), expected, finish);
    if (finish === "active") assert.equal(expected[0]?.watch?.thread, "thread-b");
  }
});

void test("an unchanged busy record can be retried after wake; a replaced record survives withdraw", async (t) => {
  const { env, dir } = watchHome(t, "running");
  let release = heldState(dir);
  const pulls = [pull(5, ["land"]), pull(6, ["land"])];
  assert.equal(await queue({ env, pulls, onWake: () => release() }).run(...enqueue), 0);
  assert.equal(records(dir)[0]?.watch?.thread, env.T3CODE_THREAD_ID);
  release = heldState(dir);
  let replacement: ReturnType<typeof addWatch> | undefined;
  const q = queue({
    env,
    pulls,
    onWake: () => {
      release();
      replacement = addWatch(dir, registration(env.T3CODE_THREAD_ID, "b".repeat(40)), Date.now());
    },
  });
  assert.equal(await q.run("withdraw", "5"), 0);
  assert.deepEqual(records(dir)[0]?.watch, replacement);
});

void test("withdraw preserves another thread's pending notice and delivered history", async (t) => {
  const { env, dir } = watchHome(t, "stopped");
  const result = { outcome: "closed", url: "" };
  const delivered = addWatch(dir, registration("thread-c"), Date.now());
  endWatch(dir, delivered, result, Date.now());
  const notice = records(dir)[0]?.pending[0];
  assert.ok(notice);
  assert.equal(markDelivered(dir, notice, Date.now()), true);
  const other = addWatch(dir, registration("thread-b"), Date.now());
  endWatch(dir, other, result, Date.now());
  const own = addWatch(dir, registration(env.T3CODE_THREAD_ID), Date.now());
  endWatch(dir, own, result, Date.now());
  assert.equal(await queue({ env }).run("withdraw", "5"), 0);
  assert.deepEqual(
    records(dir)[0]?.pending.map(({ id }) => id),
    [other.id],
  );
  assert.equal(records(dir)[0]?.delivered[0]?.notice.id, delivered.id);
});

void test("unreadable registration state keeps bytes and the wake result", async (t) => {
  const { env, dir } = watchHome(t, "enabled");
  const path = join(dir, "watches", "o~r~5.json");
  writeFileSync(path, "invalid");
  const warnings = t.mock.method(console, "error", () => {});
  const q = queue({ env });
  assert.equal(await q.run(...enqueue), 0);
  assert.equal(q.posts(), 1);
  assert.equal(readFileSync(path, "utf8"), "invalid");
  assert.ok(
    warnings.mock.calls.some((call) => /queue-watch.*action:/u.test(String(call.arguments[0]))),
  );
});

// Only a healthy service with active delivery and a successful hook can replace the hint.
void test("enqueue keeps the wait hint unless the service is healthy and delivering", async (t) => {
  for (const [health, callerExists] of [
    ["ok", true],
    ["failed", true],
    ["t3", false],
    ["t3", true],
  ] as const) {
    const { env, dir } = watchHome(t, "running");
    const assets = join(env.HOME, "assets.yaml");
    writeFileSync(assets, "preferences:\n  queue_watch:\n    delivery: t3\n");
    writeFileSync(join(dir, "watches", "health"), health);
    const t3 = join(env.HOME, ".t3");
    const version = join(t3, "runtime", "versions", "1");
    mkdirSync(version, { recursive: true });
    mkdirSync(join(t3, "userdata"));
    writeFileSync(join(version, "t3"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    writeFileSync(join(t3, "runtime", "service-state.json"), '{"activeVersion":"1"}');
    const db = new DatabaseSync(join(t3, "userdata", "statev2.sqlite"));
    const prefix = "orchestration_v2_projection_";
    try {
      db.exec(`
        CREATE TABLE ${prefix}metadata(projection_name TEXT, schema_version INTEGER);
        INSERT INTO ${prefix}metadata VALUES ('thread-projections',2);
        CREATE TABLE ${prefix}threads(thread_id TEXT, archived_at TEXT, deleted_at TEXT);
        CREATE TABLE ${prefix}runtime_requests(thread_id TEXT, kind TEXT, status TEXT);
      `);
      if (callerExists)
        db.prepare(`INSERT INTO ${prefix}threads VALUES (?,NULL,NULL)`).run(env.T3CODE_THREAD_ID);
    } finally {
      db.close();
    }
    const q = queue({ env: { ...env, AGENT_ORCHESTRATION_ASSETS: assets } });
    assert.equal(await q.run(...enqueue), 0);
    assert.equal(records(dir)[0]?.watch?.thread, env.T3CODE_THREAD_ID);
    assert.equal(
      q.lines.some((line) => line.startsWith("next: run in background:")),
      health !== "t3" || !callerExists,
    );
  }
});
