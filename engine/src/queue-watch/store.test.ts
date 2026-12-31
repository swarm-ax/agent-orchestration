import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runQueueWatch } from "./cli.ts";
import {
  addWatch,
  endWatch,
  listRecords,
  markDelivered,
  pruneDelivered,
  readWatch,
  removeWatch,
  stateDir,
  tryLock,
  updateWatch,
  type Watch,
} from "./store.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const DAY = 86_400_000;

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const dir = stateDir(env) ?? "";
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => void lines.push(line));
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  const path = (folder: string, name: string) => join(dir, folder, name);
  return {
    dir,
    lines,
    path,
    run: (...args: string[]) => runQueueWatch(args, env),
    names: (folder: string) =>
      existsSync(join(dir, folder)) ? readdirSync(join(dir, folder)).toSorted() : [],
    /** Registers a watch and ends it with a notice; returns the path of the notice. */
    notice(watch: Watch) {
      addWatch(dir, watch);
      assert.equal(endWatch(dir, watch, { pr: watch.pr, thread: watch.thread }), true);
      const name = `${watch.repo.replace("/", "__")}__${watch.pr}__${watch.id}.json`;
      assert.ok(existsSync(path("outbox", name)));
      return path("outbox", name);
    },
  };
}
const watchOf = (over: Partial<Watch> = {}): Watch => ({
  id: "1",
  repo: "o/r",
  pr: 1,
  head: HEAD,
  thread: "t1",
  labels: ["land"],
  inspect: "",
  ...over,
});

void test("an undelivered notice outlives any age; its delivered record is kept for a week", (t) => {
  const f = fixture(t);
  const now = Date.now();
  const path = f.notice(watchOf());
  pruneDelivered(f.dir, now + 800 * DAY);
  assert.deepEqual(f.names("outbox"), ["o__r__1__1.json"]);
  // Delivered late: the week starts at the delivery, not at the notice.
  const delivered = now + 30 * DAY;
  assert.equal(markDelivered(f.dir, path, delivered), true);
  assert.deepEqual([f.names("outbox"), f.names("delivered")], [[], ["o__r__1__1.json"]]);
  const waiting = f.notice(watchOf({ id: "2", pr: 2 }));
  pruneDelivered(f.dir, delivered + 6 * DAY);
  assert.deepEqual(f.names("delivered"), ["o__r__1__1.json"]);
  pruneDelivered(f.dir, delivered + 8 * DAY);
  assert.deepEqual(f.names("delivered"), []);
  assert.deepEqual(listRecords(join(f.dir, "outbox")), [waiting]);
});

void test("cancelling a wait also drops its undelivered notices, and no other's", (t) => {
  const f = fixture(t);
  const path = f.notice(watchOf());
  f.notice(watchOf({ id: "2", thread: "t2" }));
  f.notice(watchOf({ id: "3", pr: 11 }));
  // Its file name starts like the ones of o/r#1.
  f.notice(watchOf({ id: "4", repo: "o/r__1", pr: 2 }));
  removeWatch(f.dir, "o/r", 1);
  assert.deepEqual(f.names("outbox"), ["o__r__11__3.json", "o__r__1__2__4.json"]);
  assert.equal(markDelivered(f.dir, path, Date.now()), false, "it was cancelled meanwhile");
  assert.deepEqual(f.names("delivered"), []);
});

void test("a new wait replaces the notice of the same thread, not the one of another", (t) => {
  const f = fixture(t);
  f.notice(watchOf());
  f.notice(watchOf({ id: "2", thread: "t2" }));
  writeFileSync(f.path("outbox", "o__r__1__3.json"), "{");
  addWatch(f.dir, watchOf({ id: "4" }));
  assert.deepEqual(f.names("outbox"), ["o__r__1__2.json", "o__r__1__3.json"]);
  assert.deepEqual(f.names("watches"), ["o__r__1.json"]);
});

void test("nothing acts on a watch that replaced the one it read", (t) => {
  const f = fixture(t);
  const read = watchOf({ head: "" });
  addWatch(f.dir, read);
  assert.equal(updateWatch(f.dir, { ...read, head: HEAD }), true);
  const path = f.path("watches", "o__r__1.json");
  assert.equal(readWatch(path)?.head, HEAD);
  addWatch(f.dir, watchOf({ id: "2", head: OTHER }));
  assert.equal(updateWatch(f.dir, read), false);
  assert.equal(endWatch(f.dir, read, {}), false);
  assert.deepEqual([readWatch(path)?.head, f.names("outbox")], [OTHER, []]);
  assert.equal(endWatch(f.dir, watchOf({ id: "2" }), undefined), true);
  assert.deepEqual([f.names("watches"), f.names("outbox")], [[], []]);
});

void test("a stored record counts only with the values and the name the store writes", (t) => {
  const f = fixture(t);
  addWatch(f.dir, watchOf());
  const path = f.path("watches", "o__r__1.json");
  const record = readFileSync(path, "utf8");
  assert.deepEqual(readWatch(path), watchOf());
  for (const [from, to] of [
    [HEAD, "../../../escaped"],
    ['"pr":1', '"pr":2'],
    ['"id":"1"', '"id":"../1"'],
    ['"repo":"o/r"', '"repo":"../r"'],
    ['["land"]', "[1]"],
    ["{", ""],
  ] as const) {
    writeFileSync(path, record.replace(from, to));
    assert.equal(readWatch(path), undefined, to);
  }
});

void test("one holder at a time, whatever a crashed one left behind", (t) => {
  const { dir } = fixture(t);
  const path = join(dir, "any.lock");
  const release = tryLock(path, 0);
  assert.ok(release !== undefined);
  assert.equal(tryLock(path, 0), undefined);
  release();
  // The file stays; only the kernel lock counts.
  assert.ok(existsSync(path));
  const again = tryLock(path, 0);
  assert.ok(again !== undefined);
  again();
});

void test("add, status and remove say that nothing checks the watch yet", (t) => {
  const f = fixture(t);
  const wait = pythonRegex("^action: keep watching with cli\\.ts wait");
  const add = ["add", "1", "--repo", "o/r", "--head", HEAD.toUpperCase(), "--label", "Land"];
  assert.equal(f.run(...add, "--thread", "t1"), 0);
  assert.equal(f.lines[0], "watching: o/r#1 thread=t1");
  assert.match(f.lines.at(-1) ?? "", wait);
  const stored = readWatch(f.path("watches", "o__r__1.json"));
  assert.deepEqual({ ...stored, id: "1" }, watchOf());
  writeFileSync(f.path("watches", "bad.json"), "{");
  mkdirSync(join(f.dir, "outbox"));
  writeFileSync(f.path("outbox", "o__r__1__9.json"), "{}");
  f.lines.length = 0;
  assert.equal(f.run("status"), 0);
  assert.deepEqual(f.lines.slice(0, -1), [
    "queue-watch: not running",
    "watches: 2",
    `unreadable: ${f.path("watches", "bad.json")}; action: delete it`,
    `#1 o/r head=${HEAD} thread=t1`,
    "notices waiting for delivery: 1",
  ]);
  assert.match(f.lines.at(-1) ?? "", wait);
  assert.equal(f.run("remove", "1", "--repo", "o/r"), 0);
  assert.equal(f.lines.at(-1), "removed: o/r#1");
  assert.deepEqual([f.names("watches"), f.names("outbox")], [["bad.json"], []]);
});

void test("usage errors exit 2, name what to pass and register nothing", (t) => {
  const f = fixture(t);
  const cases: [string[], string][] = [
    [["add", "1"], "^error: usage: "],
    [["add", "0", "--repo", "o/r"], "^error: usage: "],
    [["add", "1", "--repo", "o/../r", "--thread", "t"], "^error: usage: "],
    [["serve"], "^error: usage: "],
    [["add", "1", "--repo", "o/r"], "action: pass --thread <id>"],
    [
      ["add", "1", "--repo", "o/r", "--thread", "t", "--head", "../../../x"],
      "not a full commit SHA; action: ",
    ],
  ];
  for (const [args, message] of cases) {
    assert.equal(f.run(...args), 2, args.join(" "));
    assert.match(f.lines.at(-1) ?? "", pythonRegex(message));
  }
  assert.deepEqual(f.names("watches"), []);
});
