import assert from "node:assert/strict";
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
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runQueueWatch } from "./cli.ts";
import { serve } from "./daemon.ts";
import type { Transport } from "./github.ts";
import { healthProblem, serviceLock, tryLock, type Health } from "./store.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const MINUTE = 60_000;
const tick = () => new Promise((done) => setImmediate(done));
const turns = async (count: number) => {
  for (let turn = 0; turn < count; turn++) await tick();
};
const pull = (number: number, over: object = {}) => ({
  number,
  state: "open",
  merged_at: null,
  html_url: `https://github.com/o/r/pull/${number}`,
  head: { sha: HEAD },
  labels: [{ name: "Land" }],
  ...over,
});
const reply = (status: number, body: unknown = {}, over: Partial<Reply> = {}): Reply => ({
  status,
  etag: '"1"',
  body: JSON.stringify(body),
  error: status === 200 || status === 304 || status === 404 ? "" : `HTTP ${status}`,
  pauseMs: undefined,
  ...over,
});
type Reply = Awaited<ReturnType<Transport["get"]>>;
type Answer = (path: string, etag: string) => Reply | Promise<Reply>;
const list = (page = 1, repo = "o/r") =>
  `/repos/${repo}/pulls?state=open&per_page=100&page=${page}`;

/** A GitHub in memory: `open` is the list, `single` what a direct read of one number answers. */
const github =
  (open: object[], single: Record<number, object> = {}): Answer =>
  (path) => {
    const number = pythonRegex("/pulls/([0-9]+)$").exec(path)?.[1];
    const body = number === undefined ? open : single[Number(number)];
    return body === undefined ? reply(404) : reply(200, body);
  };

function fixture(t: TestContext, answer: Answer) {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const dir = join(home, ".local/state/agent-orchestration/queue-watch");
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => void lines.push(line));
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  const f = {
    dir,
    lines,
    answer,
    reads: [] as string[],
    now: Date.parse("2026-01-01T00:00:00Z"),
    cancelled: 0,
  };
  const service = {
    dir,
    github: {
      get: async (path: string, etag: string) => {
        f.reads.push(`${path}${etag === "" ? "" : " conditional"}`);
        return f.answer(path, etag);
      },
      cancel: () => void (f.cancelled += 1),
    },
    log: (line: string) => void lines.push(line),
    now: () => f.now,
  };
  const run = (...args: string[]) => runQueueWatch(args, env);
  const names = (folder: string) =>
    existsSync(join(dir, folder)) ? readdirSync(join(dir, folder)).toSorted() : [];
  return Object.assign(f, {
    run,
    names,
    once: () => serve(service, 5, true),
    /** Runs the service until `done`, then stops it as SIGTERM does. */
    async until(done: () => boolean, intervalMs = 5) {
      const before = process.listeners("SIGTERM").length;
      const running = serve(service, intervalMs, false);
      const [stop] = process.listeners("SIGTERM").slice(before);
      assert.ok(stop !== undefined);
      try {
        for (let turn = 0; !done(); turn++) {
          assert.ok(turn < 3_000_000, "the service did not get there");
          await tick();
        }
      } finally {
        stop("SIGTERM");
      }
      const code = await running;
      assert.equal(process.listeners("SIGTERM").length, before);
      return code;
    },
    add: async (pr: number, repo = "o/r", head = HEAD) =>
      assert.equal(
        await run(
          "add",
          String(pr),
          `--repo=${repo}`,
          "--thread=t1",
          "--label=land",
          ...(head === "" ? [] : ["--head", head]),
        ),
        0,
      ),
    watch: (pr: number) =>
      JSON.parse(readFileSync(join(dir, `watches/o__r__${pr}.json`), "utf8")) as { head: string },
    health: () => JSON.parse(readFileSync(join(dir, "health.json"), "utf8")) as Health,
    notices: () =>
      names("outbox").map((name) => {
        const notice = JSON.parse(readFileSync(join(dir, "outbox", name), "utf8")) as Record<
          string,
          unknown
        >;
        return ["pr", "head", "thread", "outcome"].map((key) => String(notice[key])).join(" ");
      }),
  });
}

void test("one check keeps the queued, drops the merged and records every departure", async (t) => {
  const f = fixture(
    t,
    github([pull(1), pull(2, { labels: [] })], {
      2: pull(2, { labels: [] }),
      3: pull(3, { state: "closed", merged: true }),
      4: pull(4, { state: "closed" }),
      5: pull(5, { head: { sha: OTHER } }),
      7: pull(7),
    }),
  );
  for (const pr of [1, 2, 3, 4, 5, 7]) await f.add(pr);
  assert.equal(await f.once(), 0);
  // #7 is absent from the list, which can be older than the watch, but still queued.
  assert.deepEqual(f.names("watches"), ["o__r__1.json", "o__r__7.json"]);
  assert.deepEqual(f.notices(), [
    `2 ${HEAD} t1 dequeued`,
    `4 ${HEAD} t1 closed`,
    `5 ${HEAD} t1 head-changed`,
  ]);
  assert.equal(f.health().stopped, true);
});

void test("a watch without a head adopts the current one; no watches means no requests", async (t) => {
  const f = fixture(t, github([pull(1)]));
  assert.equal(await f.once(), 0);
  assert.deepEqual(f.reads, []);
  await f.add(1, "o/r", "");
  assert.equal(await f.once(), 0);
  assert.equal(f.watch(1).head, HEAD);
  assert.deepEqual(f.reads, [list()]);
});

void test("only a full SHA is a head, on the command line and in a stored record", async (t) => {
  const f = fixture(t, github([], { 1: pull(1, { state: "closed" }) }));
  assert.equal(
    await f.run("add", "1", "--repo", "o/r", "--thread", "t", "--head", "../../../x"),
    2,
  );
  assert.match(f.lines.at(-1) ?? "", pythonRegex("not a full commit SHA; action: "));
  await f.add(1);
  const path = join(f.dir, "watches/o__r__1.json");
  const record = readFileSync(path, "utf8");
  // The record's own name and its id also have to match what the service would write.
  for (const [from, to] of [
    [HEAD, "../../../escaped"],
    ['"pr":1', '"pr":2'],
    ['"id":"', '"id":"../'],
  ] as const) {
    writeFileSync(path, record.replace(from, to));
    assert.equal(await f.once(), 0);
    assert.deepEqual([f.reads, f.names("outbox")], [[], []]);
  }
});

void test("a watch registered during the read survives the end of the one it replaced", async (t) => {
  const f = fixture(t, () => reply(404));
  for (const answer of [reply(404), reply(200, pull(1, { state: "closed" }))]) {
    await f.add(1);
    f.answer = async (path) => {
      if (path === list()) return reply(200, []);
      await f.add(1, "o/r", OTHER);
      return answer;
    };
    await f.once();
    assert.equal(f.watch(1).head, OTHER);
    assert.deepEqual(f.notices(), []);
  }
});

void test("a 404 is retried apart and ends the watch, with a notice, only after a day", async (t) => {
  const f = fixture(t, github([]));
  await f.add(1);
  const direct = () => f.reads.filter((path) => path === "/repos/o/r/pulls/1").length;
  let lists = 0;
  await f.until(() => {
    if (lists === 0 && f.reads.length - direct() > 5) {
      assert.equal(direct(), 1);
      lists = f.reads.length;
      assert.deepEqual(f.names("watches"), ["o__r__1.json"]);
      f.now += 24 * 60 * MINUTE;
    }
    return f.names("watches").length === 0;
  });
  assert.equal(direct(), 2);
  assert.deepEqual(f.notices(), [`1 ${HEAD} t1 unavailable`]);
});

void test("one service at a time, whatever a crashed one left behind", async (t) => {
  const f = fixture(t, github([]));
  mkdirSync(f.dir, { recursive: true });
  const release = tryLock(serviceLock(f.dir), 0);
  assert.ok(release !== undefined);
  await assert.rejects(f.once(), pythonRegex("already runs; action: orch queue-watch status"));
  release();
  // A record of a live, reused pid does not count: only the kernel lock does.
  writeFileSync(join(f.dir, "watch.lock"), String(process.ppid));
  assert.equal(await f.once(), 0);
});

void test("a long queue is read by conditional pages, not one request per pull request", async (t) => {
  const pages = [1, 2].map((page) =>
    Array.from({ length: 100 }, (_, index) => pull(300 - page * 100 + index)),
  );
  const f = fixture(t, (path, etag) => {
    const page = Number(path.at(-1));
    return etag === "" ? reply(200, pages[page - 1] ?? []) : reply(304);
  });
  for (let pr = 100; pr < 150; pr++) await f.add(pr);
  await f.until(() => f.reads.length >= 6);
  assert.deepEqual(f.reads.slice(0, 4), [
    list(1),
    list(2),
    `${list(1)} conditional`,
    `${list(2)} conditional`,
  ]);
});

void test("a refusal stops the check, and folder changes do not shorten the pause", async (t) => {
  const f = fixture(t, () => reply(429, {}, { pauseMs: 60 * MINUTE }));
  await f.add(1);
  await f.add(1, "a/b");
  const running = f.until(
    () => f.health().consecutiveErrors === 1 && f.names("watches").length > 4,
  );
  for (const pr of [2, 3, 4]) {
    await f.add(pr);
    await turns(2_000);
  }
  assert.equal(await running, 0);
  assert.equal(f.reads.length, 1);
});

void test("the hourly budget stops the requests until the hour is over", async (t) => {
  const f = fixture(t, github([pull(1)]));
  for (let repo = 0; repo < 100; repo++) await f.add(1, `o/r${repo}`);
  // Never a 304, so every request counts.
  await f.until(() => f.lines.some((line) => line.includes("requests of this hour")));
  assert.equal(f.reads.length, 1000);
});

void test("one failing read does not hide the next pull request or repository", async (t) => {
  const inner = github([], { 2: pull(2, { state: "closed" }), 3: pull(3, { state: "closed" }) });
  const f = fixture(t, (path, etag) => {
    if (path === "/repos/o/r/pulls/1") return reply(500);
    return inner(path, etag);
  });
  for (const pr of [1, 2]) await f.add(pr);
  await f.add(3, "z/z");
  assert.equal(await f.once(), 1);
  assert.deepEqual(f.names("watches"), ["o__r__1.json"]);
  assert.equal(f.health().lastError, "o/r: HTTP 500");
  assert.equal(f.health().lastOkAt, "", "a start is not a success");
});

void test("answers of a repository nobody watches any more are forgotten", async (t) => {
  const f = fixture(t, (_path, etag) => (etag === "" ? reply(200, [pull(1)]) : reply(304)));
  await f.add(1);
  let idle = 0;
  await f.until(() => {
    if (f.reads.length === 2 && idle === 0)
      rmSync(join(f.dir, "watches/o__r__1.json"), { force: true });
    if (f.reads.length >= 2 && f.health().activeWatches === 0) idle += 1;
    if (idle === 1) void f.add(1);
    return idle > 0 && f.reads.slice(2).includes(list());
  });
});

void test("a stop makes no further request and is not a failure", async (t) => {
  let release = (_reply: Reply): void => {};
  // Only the first request hangs, so a service that went on would fail here and not hang.
  const f = fixture(t, () =>
    f.reads.length > 1 ? reply(500) : new Promise<Reply>((resolve) => (release = resolve)),
  );
  for (const repo of ["a/a", "b/b", "c/c"]) await f.add(1, repo);
  const running = f.until(() => f.reads.length === 1);
  await turns(1_000);
  const { cancelled } = f;
  release(reply(0, {}, { error: "stopping" }));
  assert.equal(await running, 0);
  assert.equal(cancelled, 1);
  assert.equal(f.reads.length, 1);
  assert.deepEqual([f.health().stopped, f.health().lastError], [true, ""]);
});

void test("a single check also ends its request on SIGTERM, and leaves no handler", async (t) => {
  const before = (["SIGTERM", "SIGINT"] as const).map((name) => process.listeners(name).length);
  let release = (_reply: Reply): void => {};
  const f = fixture(t, () => new Promise<Reply>((resolve) => (release = resolve)));
  await f.add(1);
  const running = f.once();
  await turns(1_000);
  const stop = process.listeners("SIGTERM").at(before[0] ?? 0);
  stop?.("SIGTERM");
  release(reply(0, {}, { error: "stopping" }));
  assert.equal(await running, 1, "it did not finish its check");
  assert.equal(f.cancelled, 1);
  assert.deepEqual(
    (["SIGTERM", "SIGINT"] as const).map((name) => process.listeners(name).length),
    before,
  );
});

void test("a pull request GitHub does not show keeps its watch and degrades the health", async (t) => {
  const f = fixture(t, () => reply(404));
  await f.add(1);
  assert.equal(await f.once(), 1);
  assert.deepEqual(f.names("watches"), ["o__r__1.json"]);
  const { consecutiveErrors, lastOkAt, lastError } = f.health();
  assert.deepEqual([consecutiveErrors, lastOkAt], [1, ""]);
  assert.match(lastError, pythonRegex("^o/r#1: HTTP 404; action: "));
  // It stays degraded between the retries, and the other watches keep their pace.
  await f.until(() => f.health().consecutiveErrors >= 3);
  assert.equal(f.reads.filter((path) => path === "/repos/o/r/pulls/1").length, 2);
});

void test("a deleted watches folder makes no busy loop, and the timer finds the new one", async (t) => {
  const f = fixture(t, github([pull(1)]));
  const timers: { fire: () => void; ms: number }[] = [];
  const hold = (fire: () => void, ms: number): void => void timers.push({ fire, ms });
  t.mock.method(globalThis, "setTimeout", hold as unknown as typeof setTimeout);
  const next = async () => {
    timers.at(-1)?.fire();
    await turns(2_000);
  };
  let step: Promise<void> | undefined;
  const replaceFolder = async () => {
    rmSync(join(f.dir, "watches"), { recursive: true });
    for (let check = 0; check < 4; check++) await next();
    const waiting = timers.length;
    await turns(20_000);
    assert.equal(timers.length, waiting, "nothing runs until the timer");
    await f.add(1);
    for (let check = 0; check < 2; check++) await next();
  };
  await f.until(() => {
    if (timers.length > 0) step ??= replaceFolder();
    return f.reads.length > 0;
  }, 30_000);
  await step;
  assert.ok(timers.every(({ ms }) => ms >= 1_000));
});

void test("what fails unexpectedly is reported without its text", async (t) => {
  const f = fixture(t, () => {
    throw new Error("Bearer inert-marker\nsecond line");
  });
  await f.add(1);
  assert.equal(await f.once(), 1);
  assert.equal(f.health().lastError, "o/r: unexpected failure (bad answer or state)");
  assert.ok(!f.lines.join("\n").includes("inert-marker"));
});

void test("an idle service leaves the disk alone; a watching one leaves a heartbeat", async (t) => {
  const f = fixture(t, (_path, etag) => (etag === "" ? reply(200, [pull(1)]) : reply(304)));
  const path = join(f.dir, "health.json");
  const written = () => (existsSync(path) ? statSync(path, { bigint: true }).ino : 0n);
  let first = 0n;
  const started = Date.now();
  await f.until(() => {
    if (first === 0n) {
      if (written() !== 0n && f.health().lastOkAt !== "") first = written();
      return false;
    }
    f.now += MINUTE;
    assert.equal(written(), first);
    return Date.now() - started > 100;
  });
  await f.add(1);
  let beats = 0;
  let last = 0n;
  await f.until(() => {
    if (written() !== last) beats += 1;
    last = written();
    if (f.reads.length > 3) f.now += MINUTE;
    return beats > 4;
  });
});

void test("status reports the service and keeps the manual wait until it runs", async (t) => {
  const f = fixture(t, github([]));
  await f.add(1);
  assert.equal(await f.run("status"), 0);
  assert.ok(f.lines.includes("queue-watch: not running"));
  assert.ok(f.lines.includes(`#1 o/r head=${HEAD} thread=t1`));
  assert.match(f.lines.at(-1) ?? "", pythonRegex("^action: keep watching with cli\\.ts wait"));
  assert.equal(await f.run("remove", "1", "--repo", "o/r"), 0);
  assert.deepEqual(f.names("watches"), []);
});

void test("usage errors exit 2 and name what to pass", async (t) => {
  const f = fixture(t, github([]));
  assert.equal(await f.run("add", "1"), 2);
  assert.equal(await f.run("add", "1", "--repo", "o/r"), 2);
  assert.match(f.lines.at(-1) ?? "", pythonRegex("action: pass --thread <id>"));
  assert.equal(await f.run("serve", "--interval", "1"), 2);
});

void test("only a service that should be running and is not working is a problem", (t) => {
  const { dir } = fixture(t, github([]));
  const now = Date.parse("2026-01-01T01:00:00Z");
  const health = {
    pid: process.pid,
    startedAt: "2026-01-01T00:00:00Z",
    lastOkAt: "2026-01-01T00:59:00Z",
    activeWatches: 1,
    consecutiveErrors: 0,
    lastError: "",
    stopped: false,
    once: false,
  };
  const problem = (over: object) => {
    writeFileSync(join(dir, "health.json"), JSON.stringify({ ...health, ...over }));
    return healthProblem(dir, now) ?? "none";
  };
  mkdirSync(dir, { recursive: true });
  assert.equal(healthProblem(dir, now), undefined);
  assert.equal(problem({ stopped: true }), "none");
  // The live pid of the record is not the service: nobody holds the lock.
  assert.equal(problem({}), "it ended without stopping cleanly");
  const release = tryLock(serviceLock(dir), 0);
  t.after(() => release?.());
  assert.equal(problem({}), "none");
  assert.equal(problem({ lastOkAt: "2026-01-01T00:00:00Z", activeWatches: 0 }), "none");
  assert.match(problem({ lastOkAt: "2026-01-01T00:00:00Z" }), pythonRegex("^no successful check"));
  assert.match(problem({ lastOkAt: "" }), pythonRegex("since 2026-01-01T00:00:00Z"));
  assert.match(problem({ lastOkAt: "yesterday" }), pythonRegex("since yesterday"));
  assert.match(problem({ consecutiveErrors: 3, lastError: "x" }), pythonRegex("^3 failed .*: x$"));
  assert.equal(problem({ activeWatches: "1" }), "its health record is unreadable");
});
