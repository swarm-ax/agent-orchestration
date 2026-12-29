import assert from "node:assert/strict";
import {
  chmodSync,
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
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { stagePath } from "../installer/files.ts";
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
  type Watch,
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
      record(pr, repo)?.pending.map(
        ({ thread, head }) => `${thread} ${(head ?? "").slice(0, 1)}`,
      ) ?? [],
  };
}

/** A record as `<watch> | <pending> | <delivered>`, each `<thread><first letter of the head>`. */
const summary = (record: ReturnType<typeof readRecords>[number]["record"]): string => {
  if (record === undefined) return "no file";
  const short = ({ thread, head }: { thread: string; head: string | null }) =>
    thread + (head ?? "").slice(0, 1);
  const watch = record.watch === null ? "-" : short(record.watch);
  const delivered = record.delivered.map(({ notice }) => short(notice));
  return [watch, record.pending.map(short).join(" "), delivered.join(" ")].join(" | ");
};

type Seed = { dir: string; watch: Watch; notice: Notice };
type Expected = [result: boolean | undefined, state: string];
/** Each route from `SEED`: what it answers, and what when the file changes as it takes the lock. */
type Route = {
  run: (seed: Seed) => unknown;
  answered: Expected;
  /** Somebody removed the file. */
  removed: Expected;
  /** Another thread's watch and notice took its place. */
  replaced: Expected;
  /** Another reader of the same watch set its head. */
  adopted: Expected;
};
const SEED = "t1 | t1a t2a | t1a";
const REPLACED = "t3a | t3a | ";
const ADOPTED = "t1a | t1a t2a | t1a";
const ROUTES: Record<string, Route> = {
  "register a new head": {
    run: ({ dir }) => void addWatch(dir, wanted({ head: OTHER }), NOW),
    answered: [undefined, "t1b | t2a | t1a"],
    removed: [undefined, "t1b |  | "],
    replaced: [undefined, "t1b | t3a | "],
    adopted: [undefined, "t1b | t2a | t1a"],
  },
  "register another thread": {
    run: ({ dir }) => void addWatch(dir, wanted({ thread: "t2" }), NOW),
    answered: [undefined, "t2a | t1a t2a | t1a"],
    removed: [undefined, "t2a |  | "],
    replaced: [undefined, "t2a | t3a | "],
    adopted: [undefined, "t2a | t1a t2a | t1a"],
  },
  "adopt a head": {
    run: ({ dir, watch }) => adoptHead(dir, watch, OTHER, NOW),
    answered: [true, "t1b | t2a | t1a"],
    removed: [false, "no file"],
    replaced: [false, REPLACED],
    adopted: [false, ADOPTED],
  },
  "end with a notice": {
    run: ({ dir, watch }) => endWatch(dir, watch, CLOSED, NOW),
    answered: [true, "- | t1a t2a t1 | t1a"],
    removed: [false, "no file"],
    replaced: [false, REPLACED],
    adopted: [false, ADOPTED],
  },
  "end without one": {
    run: ({ dir, watch }) => endWatch(dir, watch, undefined, NOW),
    answered: [true, "- | t1a t2a | t1a"],
    removed: [false, "no file"],
    replaced: [false, REPLACED],
    adopted: [false, ADOPTED],
  },
  // By pull request, not by watch: the only route that may drop the notice of another thread.
  cancel: {
    run: ({ dir }) => removeWatch(dir, "o/r", 1, NOW),
    answered: [true, "- |  | t1a"],
    removed: [false, "no file"],
    replaced: [true, "no file"],
    adopted: [true, "- |  | t1a"],
  },
  deliver: {
    run: ({ dir, notice }) => markDelivered(dir, notice, NOW),
    answered: [true, "t1 | t2a | t1a t1a"],
    removed: [false, "no file"],
    replaced: [false, REPLACED],
    adopted: [true, "t1a | t2a | t1a t1a"],
  },
  expire: {
    run: ({ dir }) => tidy(dir, NOW + 8 * DAY),
    answered: [undefined, "t1 | t1a t2a | "],
    removed: [undefined, "no file"],
    replaced: [undefined, REPLACED],
    adopted: [undefined, "t1a | t1a t2a | "],
  },
};

function seeded(t: TestContext) {
  const f = fixture(t);
  assert.equal(markDelivered(f.dir, f.notice(), NOW), true);
  const notice = f.notice();
  f.notice({ thread: "t2" });
  const watch = addWatch(f.dir, wanted({ head: null }), NOW);
  addWatch(f.dir, wanted({ pr: 2 }), NOW);
  assert.equal(summary(f.record()), SEED);
  const other = readFileSync(join(f.folder, "o~r~2.json"), "utf8");
  return Object.assign(f, {
    seed: { dir: f.dir, watch, notice },
    /** What no route may do: touch another pull request, or leave a staged file. */
    unharmed(name: string) {
      assert.equal(readFileSync(join(f.folder, "o~r~2.json"), "utf8"), other, name);
      assert.deepEqual(
        f.names().filter((file) => file !== "o~r~1.json"),
        ["o~r~2.json"],
        name,
      );
    },
  });
}

/** Runs `event` once, right before the next lock is taken. */
function atTheLock(t: TestContext, event: () => void) {
  const exec: (sql: string) => void = Reflect.get(DatabaseSync.prototype, "exec");
  const mock = t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, sql: string) {
      if (sql === "BEGIN IMMEDIATE") {
        mock.mock.restore();
        event();
      }
      exec.call(this, sql);
    },
  );
}

for (const [name, route] of Object.entries(ROUTES))
  void test(`${name}: what it answers, and what when the file changes at the lock`, (t) => {
    const plain = seeded(t);
    assert.deepEqual([route.run(plain.seed), summary(plain.record())], route.answered);
    plain.unharmed(name);
    const replacement = fixture(t);
    replacement.notice({ thread: "t3" });
    addWatch(replacement.dir, wanted({ thread: "t3" }), NOW);
    const other = readFileSync(replacement.path, "utf8");
    for (const event of ["removed", "replaced", "adopted"] as const) {
      const f = seeded(t);
      const text = readFileSync(f.path, "utf8");
      let inode = 0;
      atTheLock(t, () => {
        rmSync(f.path);
        if (event === "removed") return;
        const adopted = text.replace('"head":null', `"head":"${HEAD}"`);
        writeFileSync(f.path, event === "replaced" ? other : adopted);
        inode = statSync(f.path).ino;
      });
      const expected = route[event];
      assert.deepEqual([route.run(f.seed), summary(f.record())], expected, event);
      // Refused is not written again either.
      if (expected[1] === REPLACED || expected[1] === ADOPTED)
        assert.equal(statSync(f.path).ino, inode, event);
      f.unharmed(event);
    }
    const damaged = seeded(t);
    atTheLock(t, () => writeFileSync(damaged.path, "{"));
    if (name === "expire") route.run(damaged.seed);
    else
      assert.throws(() => route.run(damaged.seed), pythonRegex("^Error: cannot read .*; action: "));
    assert.equal(readFileSync(damaged.path, "utf8"), "{");
    damaged.unharmed("damaged");
  });

void test("without its lock a change is an error with an action, and changes nothing", (t) => {
  const breaks: [string, (dir: string) => void][] = [
    ["not a database", (dir) => writeFileSync(join(dir, "state.lock"), "x".repeat(5_000))],
    [
      "a folder",
      (dir) => {
        rmSync(join(dir, "state.lock"));
        mkdirSync(join(dir, "state.lock"));
      },
    ],
  ];
  for (const [name, route] of Object.entries(ROUTES)) {
    for (const [why, damage] of breaks) {
      const f = seeded(t);
      damage(f.dir);
      assert.throws(
        () => route.run(f.seed),
        (error: Error) =>
          error.message.startsWith(`cannot lock ${join(f.dir, "state.lock")} (`) &&
          error.message.includes("; action: "),
        `${name}: ${why}`,
      );
      assert.equal(summary(f.record()), SEED, `${name}: ${why}`);
    }
    const f = seeded(t);
    const mock = t.mock.method(DatabaseSync.prototype, "exec", () => {
      throw Object.assign(new Error("database is locked"), { errcode: 5 });
    });
    assert.throws(() => route.run(f.seed), pythonRegex("^Error: .* is busy; action: rerun$"), name);
    mock.mock.restore();
    assert.equal(summary(f.record()), SEED, name);
  }
});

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
  assert.equal(endWatch(f.dir, addWatch(f.dir, wanted(), NOW), undefined, NOW), true);
  assert.deepEqual(f.names(), []);
  f.notice();
  assert.equal(endWatch(f.dir, addWatch(f.dir, wanted(), NOW), undefined, NOW), true);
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
  const blank = addWatch(f.dir, wanted({ head: null }), NOW);
  addWatch(f.dir, wanted(), NOW);
  assert.deepEqual(f.pending(), ["t1 a", "t2 a"]);
  assert.equal(adoptHead(f.dir, blank, OTHER, NOW), false, "another watch replaced it");
  assert.equal(endWatch(f.dir, blank, CLOSED, NOW), false, "another watch replaced it");
  assert.deepEqual([f.record()?.watch?.head, f.pending()], [HEAD, ["t1 a", "t2 a"]]);
  const current = addWatch(f.dir, wanted({ head: null }), NOW);
  assert.equal(adoptHead(f.dir, current, OTHER, NOW), true);
  assert.deepEqual([f.record()?.watch?.head, f.pending()], [OTHER, ["t2 a"]]);
  addWatch(f.dir, wanted({ thread: "t3", head: OTHER }), NOW);
  assert.deepEqual(f.pending(), ["t2 a"]);
  addWatch(f.dir, wanted({ thread: "t2", head: OTHER }), NOW);
  assert.deepEqual(f.pending(), []);
  // Nor is a notice older because its own head was never read.
  endWatch(f.dir, addWatch(f.dir, wanted({ head: null }), NOW), CLOSED, NOW);
  addWatch(f.dir, wanted(), NOW);
  assert.deepEqual(f.pending(), ["t1 "]);
});

void test("of two readers of a watch without a head, only the first one sets it", (t) => {
  const f = fixture(t);
  f.notice();
  addWatch(f.dir, wanted({ head: null }), NOW);
  const [first, second] = [f.record()?.watch, f.record()?.watch];
  assert.ok(first && second);
  assert.equal(adoptHead(f.dir, first, HEAD, NOW), true);
  assert.equal(adoptHead(f.dir, second, OTHER, NOW), false);
  assert.equal(endWatch(f.dir, second, CLOSED, NOW), false, "it judged a watch without a head");
  assert.deepEqual([f.record()?.watch?.head, f.pending()], [HEAD, ["t1 a"]]);
  // Whoever reads it again can end it, but its head is set once.
  const current = f.record()?.watch;
  assert.ok(current);
  assert.equal(adoptHead(f.dir, current, OTHER, NOW), false);
  assert.equal(endWatch(f.dir, current, CLOSED, NOW), true);
  assert.deepEqual(f.pending(), ["t1 a", "t1 a"]);
  // The same head is not the same watch.
  const older = addWatch(f.dir, wanted({ head: null }), NOW);
  const newer = addWatch(f.dir, wanted({ head: null }), NOW);
  assert.equal(adoptHead(f.dir, older, OTHER, NOW), false);
  assert.equal(endWatch(f.dir, older, CLOSED, NOW), false);
  assert.deepEqual([f.record()?.watch, f.pending()], [newer, ["t1 a", "t1 a"]]);
});

void test("only what the writer stages is a leftover, whatever a repository is called", (t) => {
  const f = fixture(t);
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const repos = ["orch.tmp.x/r", `orch.tmp.${id.slice(0, 30)}/r`, "orch.tmp./orch.tmp."];
  for (const repo of repos) f.notice({ repo });
  const foreign = [
    "orch.tmp.notes",
    `orch.tmp.${id}.json.bak`,
    `orch.tmp.${id}\n`,
    `x.orch.tmp.${id}`,
  ];
  for (const name of foreign) writeFileSync(join(f.folder, name), "");
  const kept = f.names();
  for (let turn = 0; turn < 3; turn++) writeFileSync(stagePath(f.folder), "{");
  tidy(f.dir, NOW);
  assert.deepEqual(f.names(), kept);
  for (const repo of repos) assert.deepEqual(f.pending(1, repo), ["t1 a"], repo);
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
    markDelivered(f.dir, f.notice(), NOW);
    const notice = f.notice();
    const watch = addWatch(f.dir, wanted({ thread: "t2", head: null }), NOW);
    addWatch(f.dir, wanted({ pr: 2 }), NOW);
    const before = [f.record(), f.record(2), f.names()];
    const steps: [string, () => unknown][] = [
      ["register", () => addWatch(f.dir, wanted({ head: OTHER }), NOW)],
      ["head", () => adoptHead(f.dir, watch, OTHER, NOW)],
      ["cancel", () => removeWatch(f.dir, "o/r", 1, NOW)],
      ["cancel the whole file", () => removeWatch(f.dir, "o/r", 2, NOW)],
      ["end", () => endWatch(f.dir, watch, CLOSED, NOW)],
      ["deliver", () => markDelivered(f.dir, notice, NOW)],
      ["expire", () => tidy(f.dir, NOW + 8 * DAY)],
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
    assert.equal(endWatch(f.dir, watch, CLOSED, NOW), true, "and the retry works");
    assert.deepEqual(f.pending(), ["t1 a", "t2 "]);
    mkdirSync(stagePath(f.folder));
    assert.throws(() => tidy(f.dir, NOW), pythonRegex("^Error: cannot write .*; action: "));
  },
);

void test("a record it cannot use is an error everywhere, and stays as it is", (t) => {
  const f = fixture(t);
  const notice = f.notice();
  const watch = addWatch(f.dir, wanted(), NOW);
  const text = readFileSync(f.path, "utf8");
  addWatch(f.dir, wanted({ pr: 2 }), NOW);
  const refuses = (name: string, reason: string) => {
    const message = `cannot read ${f.path} (${reason}); action: `;
    for (const step of [
      () => addWatch(f.dir, wanted(), NOW),
      () => adoptHead(f.dir, watch, OTHER, NOW),
      () => removeWatch(f.dir, "o/r", 1, NOW),
      () => endWatch(f.dir, watch, CLOSED, NOW),
      () => markDelivered(f.dir, notice, NOW),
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
  // One identity for two things: confirming or ending one would act on both.
  const twice = JSON.parse(text) as { watch: Watch; pending: Notice[]; delivered: unknown[] };
  const again = { ...notice, outcome: "merged" };
  const history = { notice: again, deliveredAt: notice.detectedAt };
  for (const [name, over] of Object.entries({
    "two notices to deliver": { pending: [notice, again] },
    "one to deliver and one delivered": { delivered: [history] },
    "two delivered": { pending: [], delivered: [history, history] },
    "a watch and its notice": { watch: { ...twice.watch, id: notice.id } },
  })) {
    const written = `${JSON.stringify({ ...twice, ...over })}\n`;
    writeFileSync(f.path, written);
    refuses(name, "not a queue-watch record");
    assert.equal(readFileSync(f.path, "utf8"), written, name);
  }
  // Writing it again would lose what these say.
  const cut = (at: string): Buffer => {
    const bytes = Buffer.from(text);
    bytes[bytes.indexOf(at) + at.length - 1] = 0xff;
    return bytes;
  };
  for (const [name, bytes] of Object.entries({
    "a byte of the thread": cut('"thread":"t'),
    "a byte of the label": cut('"labels":["l'),
    "a byte of the outcome": cut('"outcome":"c'),
    "a byte of the address": cut('"url":"h'),
    "a list that is there twice": Buffer.from(text.replace("{", '{"pending":[{}],')),
  })) {
    writeFileSync(f.path, bytes);
    refuses(name, "not a queue-watch record");
    assert.ok(readFileSync(f.path).equals(bytes), name);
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

void test("any text that is whole stays as it was, also the replacement character", (t) => {
  const f = fixture(t);
  const said = 'hilo ñ 🧵 \u2028 \ufffd \u0000 \\ " \ud800';
  const notice = f.notice({ thread: said, inspect: said, labels: [said] });
  assert.deepEqual([notice.thread, notice.inspect], [said, said]);
  addWatch(f.dir, wanted({ thread: "t2" }), NOW);
  assert.equal(markDelivered(f.dir, notice, NOW), true);
  assert.equal(f.record()?.delivered[0]?.notice.thread, said);
});

void test("a folder it cannot read is not an empty one", (t) => {
  const f = fixture(t);
  assert.deepEqual(readRecords(f.dir), []);
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(f.folder, "");
  for (const step of [() => readRecords(f.dir), () => tidy(f.dir, NOW)])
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
    // Not read yet is `null`, never an empty text.
    { head: "" },
  ])
    assert.throws(() => addWatch(f.dir, wanted(over), NOW), pythonRegex("^Error: not a valid "));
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
  // No lock is an error, never "busy": waiting would not help.
  assert.throws(
    () => tryLock(join(path, "in-a-file.lock"), 0),
    pythonRegex("^Error: cannot lock .*; action: "),
  );
});
