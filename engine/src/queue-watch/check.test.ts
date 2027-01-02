import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createCheck } from "./check.ts";
import type { Reply } from "./github.ts";
import { addWatch, endWatch, markDelivered, readRecords } from "./store.ts";

const DAY = 86_400_000;
const HEAD = "a".repeat(40);
const pull = {
  number: 1,
  head: { sha: HEAD },
  state: "open",
  merged_at: null,
  labels: [{ name: "Land" }],
  html_url: "https://github.com/o/r/pull/1",
};
const registration = { repo: "o/r", pr: 1, head: HEAD, thread: "t", labels: ["land"], inspect: "" };
const reply = (status: number, data?: unknown, etag = '"known"', pauseMs?: number): Reply => ({
  status,
  body: data === undefined ? "" : JSON.stringify(data),
  etag,
  pauseMs,
  error: status === 0 ? "failed request" : "",
});

/*
 * Route                  Answers                 Defers unchanged          Never
 * Successful list        current watch           terminal to detail        end from list
 * Failed check           failure                 watch and prior ETag      infer absence
 * Paused success         result already read     all later requests        bypass pause
 * Identity changed       re-read                 retry with fresh input    reuse stale observation
 * Tidy / interrupted end durable records         unfinished watch          expire pending
 */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-queue-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const now = () => clock;
  const calls: [string, string][] = [];
  const answers: (() => Reply)[] = [];
  const check = createCheck(
    dir,
    {
      cancel: () => assert.fail("a check does not own signal handling"),
      get: (path, etag) => {
        calls.push([path, etag]);
        return Promise.resolve(answers.shift()?.() ?? assert.fail("unexpected request"));
      },
    },
    now,
  );
  const run = (...replies: (() => Reply)[]) => {
    answers.push(...replies);
    return check(new AbortController().signal);
  };
  const register = (changes = {}) => addWatch(dir, { ...registration, ...changes }, now());
  return {
    dir,
    run,
    register,
    calls,
    now,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}
const active = () => reply(200, [pull]);
const closed = () => reply(200, { ...pull, state: "closed" });

void test("an unreadable record does not stop the watches in other records", async (t) => {
  const f = fixture(t);
  f.register();
  const bad = join(f.dir, "watches", "a~a~1.json");
  writeFileSync(bad, "{");
  const result = await f.run(() => reply(200, []), closed);
  assert.ok(result.error.includes("cannot be read"));
  const [record] = readRecords(f.dir).flatMap((entry) => entry.record ?? []);
  assert.ok(record);
  assert.equal(record.watch, null);
  assert.equal(record.pending[0]?.outcome, "closed");
});

void test("an unreadable record stays reported beside a 404 warning and beside another failure", async (t) => {
  const f = fixture(t);
  f.register();
  writeFileSync(join(f.dir, "watches", "a~a~1.json"), "{");
  const missing = await f.run(
    () => reply(200, []),
    () => reply(404),
  );
  assert.ok(missing.error.includes("cannot be read"));
  assert.ok(!missing.error.includes("cannot see a watched PR"));
  assert.equal(missing.warnings.length, 1);
  assert.ok((missing.warnings[0]?.message ?? "").includes("o/r#1 not found on GitHub"));

  const failed = await f.run(() => reply(500));
  assert.ok(failed.error.includes("cannot be read"));
  assert.ok(failed.error.includes("queue watch check failed"));
});

void test("corrupt records and malformed or failed replies preserve the watch and prior ETag", async (t) => {
  const f = fixture(t);
  const watch = f.register();
  assert.equal((await f.run(active)).error, "");
  const bad = join(f.dir, "watches", "corrupt.json");
  writeFileSync(bad, "{");
  assert.ok((await f.run(active)).error.includes("cannot be read"));
  assert.equal(f.calls.length, 2);
  assert.equal(readRecords(f.dir).find(({ path }) => path === bad)?.record, undefined);
  rmSync(bad);
  for (const result of [
    reply(0),
    reply(200, [{ ...pull, state: "unknown" }], '"wrong"'),
    reply(500),
  ]) {
    assert.notEqual((await f.run(() => result)).error, "");
    assert.deepEqual(readRecords(f.dir)[0]?.record?.watch, watch);
  }
  assert.equal((await f.run(() => reply(304))).error, "");
  assert.deepEqual(
    f.calls.map(([, etag]) => etag),
    ["", '"known"', '"known"', '"known"', '"known"', '"known"'],
  );
});

void test("a 200 pause applies before the next request, even with another repository ready", async (t) => {
  const f = fixture(t);
  f.register({ head: null });
  const other = f.register({ repo: "z/r" });
  assert.equal((await f.run(() => reply(200, [pull], '"known"', 10_000))).pauseMs, 10_000);
  assert.equal((await f.run()).pauseMs, 10_000);
  assert.equal(f.calls.length, 1);
  assert.equal(readRecords(f.dir)[0]?.record?.watch?.head, HEAD);
  assert.deepEqual(readRecords(f.dir)[1]?.record?.watch, other);
  f.advance(10_000);
  assert.equal((await f.run(() => reply(304), active)).error, "");
  assert.equal(f.calls.length, 3);
});

void test("a transport pause of zero still ends the pass after an authentication failure", async (t) => {
  const f = fixture(t);
  f.register();
  f.register({ repo: "z/r" });
  const failure = await f.run(() => reply(0, undefined, "", 0));
  assert.notEqual(failure.error, "");
  assert.ok(failure.pauseMs > 0);
  assert.equal(f.calls.length, 1);
});

for (const head of [null, HEAD]) {
  void test(`replacement during ${head === null ? "adopt" : "end"} defers the stale answer`, async (t) => {
    const f = fixture(t);
    f.register({ head });
    let replacement;
    await f.run(
      () => reply(200, []),
      () => {
        replacement = f.register({ thread: "new", head: "b".repeat(40) });
        return closed();
      },
    );
    assert.deepEqual(readRecords(f.dir)[0]?.record, {
      watch: replacement,
      pending: [],
      delivered: [],
    });
    await f.run(
      () => reply(304),
      () => reply(304),
    );
    assert.equal(readRecords(f.dir)[0]?.record?.pending[0]?.thread, "new");
  });
}

void test("tidy runs at start and periodically, with pending notices as the negative control", async (t) => {
  const f = fixture(t);
  endWatch(f.dir, f.register(), { outcome: "closed", url: "" }, f.now());
  const old = readRecords(f.dir)[0]?.record?.pending[0];
  assert.ok(old);
  markDelivered(f.dir, old, f.now());
  endWatch(f.dir, f.register(), { outcome: "closed", url: "" }, f.now());
  const staged = join(f.dir, "watches", "orch.tmp.00000000-0000-0000-0000-000000000000");
  writeFileSync(staged, "staged");
  await f.run();
  assert.equal(existsSync(staged), false);
  assert.equal(readRecords(f.dir)[0]?.record?.delivered.length, 1);
  f.advance(8 * DAY);
  writeFileSync(staged, "staged again");
  await f.run();
  const record = readRecords(f.dir)[0]?.record;
  assert.equal(existsSync(staged), false);
  assert.equal(record?.delivered.length, 0);
  assert.equal(record.pending.length, 1);
  assert.equal(f.calls.length, 0);
});

void test("a terminal candidate is confirmed, and merged ends quietly", async (t) => {
  const f = fixture(t);
  const watching = f.register();
  await f.run(
    () => reply(200, [{ ...pull, labels: [] }]),
    () => reply(200, pull),
  );
  assert.deepEqual(readRecords(f.dir)[0]?.record?.watch, watching);
  await f.run(
    () => reply(304),
    () => reply(200, { ...pull, merged_at: "2026-01-01T01:00:00Z" }),
  );
  assert.deepEqual(readRecords(f.dir), []);
});

void test("a single 404 watch quarantines with a warning, keeps check healthy, and ends unavailable on retry", async (t) => {
  const f = fixture(t);
  const watching = f.register();
  const absent = () => reply(404);
  const first = await f.run(() => reply(200, []), absent);
  assert.equal(first.error, "");
  assert.equal(first.warnings[0]?.id, watching.id);
  assert.ok((first.warnings[0]?.message ?? "").includes("o/r#1 not found on GitHub"));
  const during = await f.run(() => reply(304));
  assert.equal(during.error, "");
  assert.deepEqual(during.warnings, first.warnings);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(readRecords(f.dir)[0]?.record?.watch, watching);
  f.advance(10 * 60_000);
  const final = await f.run(() => reply(304), absent);
  assert.equal(final.error, "");
  assert.equal(final.warnings[0]?.id, `${watching.id}:final`);
  assert.ok((final.warnings[0]?.message ?? "").includes("marking unavailable"));
  const record = readRecords(f.dir)[0]?.record;
  assert.ok(record !== undefined);
  assert.equal(record.watch, null);
  assert.deepEqual(
    record.pending.map(({ outcome }) => outcome),
    ["unavailable"],
  );
});

void test("a 404 watch alongside a healthy watch keeps check healthy while the healthy watch finishes", async (t) => {
  const f = fixture(t);
  const missingWatch = f.register({ repo: "o/r", pr: 3829 });
  f.register({ repo: "swarm-ax/agent-orchestration", pr: 3869 });
  const healthyPull = {
    ...pull,
    number: 3869,
    state: "closed",
    html_url: "https://github.com/swarm-ax/agent-orchestration/pull/3869",
  };
  const result = await f.run(
    () => reply(200, []),
    () => reply(404),
    () => reply(200, []),
    () => reply(200, healthyPull),
  );
  assert.equal(result.error, "");
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0]?.id, missingWatch.id);
  assert.ok((result.warnings[0]?.message ?? "").includes("o/r#3829 not found on GitHub"));
  const records = readRecords(f.dir);
  const missingRecord = records.find(({ record }) => record?.watch?.id === missingWatch.id)?.record;
  assert.deepEqual(missingRecord?.watch, missingWatch);
  const healthyRecord = records.find(({ path }) => path.includes("3869"))?.record;
  assert.equal(healthyRecord?.watch, null);
  assert.equal(healthyRecord.pending[0]?.outcome, "closed");
});

void test("a list 404 falls through to direct reads and starts no absence window on its own", async (t) => {
  const f = fixture(t);
  const watch = f.register();
  const absent = () => reply(404);
  const visible = () => reply(200, pull);
  const first = await f.run(absent, visible);
  assert.equal(first.error, "");
  assert.deepEqual(first.warnings, []);
  assert.deepEqual(readRecords(f.dir)[0]?.record?.watch, watch);
  f.advance(DAY);
  const second = await f.run(absent, absent);
  assert.equal(second.error, "");
  assert.equal(second.warnings[0]?.id, watch.id);
  assert.ok((second.warnings[0]?.message ?? "").includes("o/r#1 not found on GitHub"));
  assert.deepEqual(readRecords(f.dir)[0]?.record?.pending, []);
  f.advance(10 * 60_000);
  const third = await f.run(absent, absent);
  assert.equal(third.error, "");
  assert.equal(third.warnings[0]?.id, `${watch.id}:final`);
  assert.ok((third.warnings[0]?.message ?? "").includes("marking unavailable"));
  const record = readRecords(f.dir)[0]?.record;
  assert.ok(record !== undefined);
  assert.equal(record.watch, null);
  assert.deepEqual(
    record.pending.map(({ outcome }) => outcome),
    ["unavailable"],
  );
  assert.deepEqual(
    f.calls.map(([path]) => path),
    [
      "/repos/o/r/pulls?state=open&per_page=100&page=1",
      "/repos/o/r/pulls/1",
      "/repos/o/r/pulls?state=open&per_page=100&page=1",
      "/repos/o/r/pulls/1",
      "/repos/o/r/pulls?state=open&per_page=100&page=1",
      "/repos/o/r/pulls/1",
    ],
  );
});

for (const status of [403, 451]) {
  for (const route of ["list", "direct"]) {
    void test(`persistent ${status} on the ${route} reports a failure without ending the watch`, async (t) => {
      const f = fixture(t);
      const watch = f.register();
      const denied = () => reply(status);
      const replies = route === "list" ? [denied] : [() => reply(404), denied];
      for (let day = 0; day < 3; day++) {
        assert.notEqual((await f.run(...replies)).error, "");
        f.advance(DAY);
      }
      assert.equal(f.calls.length, 3 * replies.length);
      assert.deepEqual(readRecords(f.dir)[0]?.record, { watch, pending: [], delivered: [] });
    });
  }
}
