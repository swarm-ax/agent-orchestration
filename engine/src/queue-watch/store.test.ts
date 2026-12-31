import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runQueueWatch } from "./cli.ts";
import {
  addWatch,
  adoptHead,
  endWatch,
  markDelivered,
  readRecords,
  removeWatch,
  stateDir,
  tidy,
  tryLock,
  type Notice,
  type Registration,
} from "./store.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const DAY = 86_400_000;
const NOW = Date.parse("2026-01-01T00:00:00Z");
const CLOSED = { outcome: "closed", url: "https://github.com/o/r/pull/1" };
const wanted = (over: Partial<Registration> = {}): Registration => ({
  repo: "o/r",
  pr: 1,
  head: HEAD,
  thread: "t1",
  labels: ["land"],
  inspect: "",
  ...over,
});

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const dir = stateDir(env) ?? "";
  const folder = join(dir, "watches");
  const record = (pr = 1, repo = "o/r") => {
    const name = `/${repo.replace("/", "~")}~${pr}.json`;
    return readRecords(dir).find(({ path }) => path.endsWith(name))?.record;
  };
  const errors: string[] = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", (line: string) => void errors.push(line));
  return {
    dir,
    folder,
    record,
    errors,
    path: join(folder, "o~r~1.json"),
    names: () => readdirSync(folder).toSorted(),
    run: (...args: string[]) => runQueueWatch(args, env),
    /** Registers a watch and ends it with a notice, which it returns. */
    notice(over: Partial<Registration> = {}): Notice {
      const watch = addWatch(dir, wanted(over), NOW);
      assert.equal(endWatch(dir, watch, CLOSED, NOW), true);
      const notice = record(watch.pr, watch.repo)?.pending.at(-1);
      assert.ok(notice !== undefined);
      return notice;
    },
    /** What waits for delivery, as `<thread> <first letter of the head>`. */
    pending: (pr = 1, repo = "o/r") =>
      record(pr, repo)?.pending.map(({ thread, head }) => `${thread} ${head.slice(0, 1)}`) ?? [],
  };
}

void test("the end of a watch is one write: no watch, and its notice", (t) => {
  const f = fixture(t);
  const watch = addWatch(f.dir, wanted({ repo: "O/R" }), NOW);
  assert.deepEqual(f.record()?.watch, { id: watch.id, ...wanted() });
  assert.equal(endWatch(f.dir, watch, CLOSED, NOW), true);
  assert.deepEqual(f.record(), {
    watch: null,
    pending: [
      {
        id: watch.id,
        repo: "o/r",
        pr: 1,
        head: HEAD,
        thread: "t1",
        outcome: "closed",
        url: CLOSED.url,
        inspect: "",
        detectedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    delivered: [],
  });
  // A retry that saw something else, after a failure that hid the first write.
  assert.equal(endWatch(f.dir, watch, { outcome: "dequeued", url: "" }, NOW), false);
  assert.deepEqual(
    f.record()?.pending.map(({ outcome }) => outcome),
    ["closed"],
  );
});

void test("an end without a notice leaves no file, unless something else is in it", (t) => {
  const f = fixture(t);
  assert.equal(endWatch(f.dir, addWatch(f.dir, wanted()), undefined), true);
  assert.deepEqual(f.names(), []);
  f.notice();
  assert.equal(endWatch(f.dir, addWatch(f.dir, wanted()), undefined), true);
  assert.deepEqual([f.record()?.watch, f.pending()], [null, ["t1 a"]]);
});

void test("a notice outlives any age; once delivered it stays for a week", (t) => {
  const f = fixture(t);
  const first = f.notice();
  const second = f.notice({ thread: "t2" });
  tidy(f.dir, NOW + 800 * DAY);
  assert.deepEqual(f.pending(), ["t1 a", "t2 a"]);
  // Delivered late: the week starts at the delivery, not at the notice.
  const delivered = NOW + 30 * DAY;
  assert.equal(markDelivered(f.dir, first, delivered), true);
  assert.equal(markDelivered(f.dir, first, delivered), false, "it is not pending any more");
  tidy(f.dir, delivered + 6 * DAY);
  assert.deepEqual(f.record()?.delivered, [
    { notice: first, deliveredAt: "2026-01-31T00:00:00.000Z" },
  ]);
  // Any write drops what expired, not only the periodic one.
  assert.equal(markDelivered(f.dir, second, delivered + 8 * DAY), true);
  assert.deepEqual(
    f.record()?.delivered.map(({ notice }) => notice.thread),
    ["t2"],
  );
  tidy(f.dir, delivered + 16 * DAY);
  assert.deepEqual(f.names(), []);
});

void test("a new head makes only older notices of the same thread obsolete", (t) => {
  const f = fixture(t);
  f.notice();
  f.notice({ thread: "t2" });
  // An unknown head proves nothing about them, and neither does the same one.
  const blank = addWatch(f.dir, wanted({ head: "" }));
  addWatch(f.dir, wanted());
  assert.deepEqual(f.pending(), ["t1 a", "t2 a"]);
  assert.equal(adoptHead(f.dir, blank, OTHER), false, "another watch replaced it");
  assert.equal(endWatch(f.dir, blank, CLOSED), false, "another watch replaced it");
  assert.deepEqual([f.record()?.watch?.head, f.pending()], [HEAD, ["t1 a", "t2 a"]]);
  const current = addWatch(f.dir, wanted({ head: "" }));
  assert.equal(adoptHead(f.dir, current, OTHER), true);
  assert.deepEqual([f.record()?.watch?.head, f.pending()], [OTHER, ["t2 a"]]);
  addWatch(f.dir, wanted({ thread: "t3", head: OTHER }));
  assert.deepEqual(f.pending(), ["t2 a"]);
  addWatch(f.dir, wanted({ thread: "t2", head: OTHER }));
  assert.deepEqual(f.pending(), []);
});

void test("cancelling drops the notices of that pull request and of no other", (t) => {
  const f = fixture(t);
  const delivered = f.notice();
  assert.equal(markDelivered(f.dir, delivered, NOW), true);
  const waiting = f.notice({ thread: "t2" });
  f.notice({ pr: 11 });
  f.notice({ repo: "o/r~1".replace("~", "__"), pr: 1 });
  assert.equal(removeWatch(f.dir, "O/r", 1, NOW), true);
  assert.equal(removeWatch(f.dir, "o/r", 1, NOW), false, "nothing is left to cancel");
  assert.deepEqual([f.record()?.watch, f.pending()], [null, []]);
  assert.equal(f.record()?.delivered.length, 1);
  assert.deepEqual([f.pending(11), f.pending(1, "o/r__1")], [["t1 a"], ["t1 a"]]);
  assert.equal(markDelivered(f.dir, waiting, NOW), false, "it was cancelled meanwhile");
});

void test(
  "a write that fails changes nothing and says what to do",
  { skip: process.getuid?.() === 0 },
  (t) => {
    const f = fixture(t);
    const notice = f.notice();
    const watch = addWatch(f.dir, wanted({ thread: "t2", head: "" }));
    addWatch(f.dir, wanted({ pr: 2 }));
    const before = [f.record(), f.record(2), f.names()];
    const steps: [string, () => unknown][] = [
      ["register", () => addWatch(f.dir, wanted({ head: OTHER }))],
      ["head", () => adoptHead(f.dir, watch, OTHER)],
      ["cancel", () => removeWatch(f.dir, "o/r", 1)],
      ["cancel the whole file", () => removeWatch(f.dir, "o/r", 2)],
      ["end", () => endWatch(f.dir, watch, CLOSED)],
      ["deliver", () => markDelivered(f.dir, notice)],
    ];
    chmodSync(f.folder, 0o500);
    try {
      for (const [name, step] of steps) {
        assert.throws(step, pythonRegex(`^Error: cannot write .* \\(EACCES\\); action: `), name);
        assert.deepEqual([f.record(), f.record(2), f.names()], before, name);
      }
    } finally {
      chmodSync(f.folder, 0o700);
    }
    assert.equal(endWatch(f.dir, watch, CLOSED), true, "and the retry works");
    assert.deepEqual(f.pending(), ["t1 a", "t2 "]);
  },
);

void test("a record it cannot use is an error everywhere, and stays as it is", (t) => {
  const f = fixture(t);
  const notice = f.notice();
  const watch = addWatch(f.dir, wanted());
  const text = readFileSync(f.path, "utf8");
  addWatch(f.dir, wanted({ pr: 2 }));
  const refuses = (name: string, reason: string) => {
    const message = `cannot read ${f.path} (${reason}); action: `;
    for (const step of [
      () => addWatch(f.dir, wanted()),
      () => removeWatch(f.dir, "o/r", 1),
      () => endWatch(f.dir, watch, CLOSED),
      () => markDelivered(f.dir, notice),
    ])
      assert.throws(step, (error: Error) => error.message.startsWith(message), name);
    tidy(f.dir, NOW + 800 * DAY);
    const [bad, good] = readRecords(f.dir);
    assert.deepEqual([bad?.record, bad?.problem.startsWith(message)], [undefined, true], name);
    assert.equal(good?.record?.watch?.pr, 2);
    assert.equal(f.run("status"), 2, name);
    assert.equal(f.errors.at(-1)?.startsWith(`error: ${message}`), true);
  };
  for (const [from, to] of [
    ["{", ""],
    [text, ""],
    [text, "null"],
    [text, '{"watch":null}'],
    ['"pr":1', '"pr":2'],
    ['"pr":1', '"pr":"1"'],
    ['"repo":"o/r"', '"repo":"../r"'],
    [HEAD, "../../../escaped"],
    [`"thread":"t1"`, `"thread":" "`],
    ['["land"]', "[1]"],
    ['"delivered":[]', '"delivered":[{}]'],
  ] as const) {
    assert.ok(text.includes(from));
    writeFileSync(f.path, text.replace(from, to));
    refuses(to, "not a queue-watch record");
    assert.equal(readFileSync(f.path, "utf8"), text.replace(from, to));
  }
  rmSync(f.path);
  mkdirSync(f.path);
  refuses("folder", "not a regular file");
  rmSync(f.path, { recursive: true });
  writeFileSync(join(f.dir, "target"), text);
  symlinkSync(join(f.dir, "target"), f.path);
  refuses("link", "ELOOP");
  if (process.getuid?.() === 0) return;
  rmSync(f.path);
  writeFileSync(f.path, text, { mode: 0 });
  refuses("no permission", "EACCES");
});

void test("a folder it cannot read is not an empty one", (t) => {
  const f = fixture(t);
  assert.deepEqual(readRecords(f.dir), []);
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(f.folder, "");
  for (const step of [() => readRecords(f.dir), () => tidy(f.dir)])
    assert.throws(step, pythonRegex("^Error: cannot read .*watches \\(ENOTDIR\\); action: "));
  assert.equal(f.run("status"), 2);
});

void test("the store itself refuses what it could not read back", (t) => {
  const f = fixture(t);
  for (const over of [
    { pr: 9_007_199_254_740_992 },
    { pr: 0 },
    { repo: "o/r\n" },
    { repo: "o/../../r" },
    { repo: `${"o".repeat(40)}/r` },
    { thread: "\t" },
    { head: `${HEAD}\n` },
  ])
    assert.throws(() => addWatch(f.dir, wanted(over)), pythonRegex("^Error: not a valid "));
  assert.deepEqual(readRecords(f.dir), []);
});

void test("one holder at a time, whatever a crashed one left behind", (t) => {
  const path = join(fixture(t).dir, "any.lock");
  const release = tryLock(path, 0);
  assert.ok(release !== undefined);
  assert.equal(tryLock(path, 0), undefined);
  release();
  // The file stays; only the kernel lock counts.
  const again = tryLock(path, 0);
  assert.ok(again !== undefined);
  again();
});
