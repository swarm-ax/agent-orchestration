// A recorded turn on a real ledger: the lock order (the reviews lock first, the ledger's writers' lock
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, test } from "node:test";

// only around the admission and the write), the admission hold, and the deferrals that leave the
// ledger as it was. Another process probes the writers' lock at each step that must hold it.
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { LedgerAccessError, ledgerEntries, recordReview, reviewWriter } from "./entry.ts";
import type { RecordInput, RecordPorts, Row } from "./entry.ts";
import { A, B, capRecorder, recorder } from "./record-harness.process.test.ts";
import type { CapState } from "./record-harness.process.test.ts";
import { Defer } from "./report-text.ts";

const temp = realpathSync(mkdtempSync(join(resolve(tmpdir()), "ao-record-store-")));
after(() => rmSync(temp, { recursive: true, force: true }));
let made = 0;

/** A fresh ledger holding `rows`. */
function ledger(rows: readonly Row[] = []): string {
  const folder = join(temp, `case-${made++}`);
  mkdirSync(folder);
  const path = join(folder, "ledger.jsonl");
  writeFileSync(path, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  return path;
}

const self: Row = { event: "self-review", run_id: "s1", repo: "x", ref: "main", base: A, head: B };
const round: Row = {
  ...self,
  event: "review-round",
  run_id: "r1",
  dirty: false,
  result: "findings",
};
const input = (path: string, record: Row): RecordInput => ({
  path,
  record,
  now: "2026-01-01T12:30:45",
  selfLimit: 2,
  aliases: new Map(),
  options: { max_rounds: 3, on_cap: "final-review", post_cap_fix_review: "never" },
  adjudicate: false,
  coordinates: { base: A, head: B },
});
/** No assets file: no ledger preferences, and Python's 2 MB rotation. */
const NO_ASSETS = { map: new Map(), text: "" };
const writer = (path: string) =>
  reviewWriter(path, NO_ASSETS, {
    env: { AO_HOST_ID: "host-1" },
    skillVersion: "1.2.3",
    durable: false,
  });

/** Ports over the real ledger and its writer; `seen` records the order of the steps. */
function ports(path: string, seen: string[], overrides: Partial<RecordPorts> = {}): RecordPorts {
  const calls: unknown[][] = [];
  const state: CapState = {
    rounds: [],
    decision: {},
    final: {},
    snapshots: [],
    policy: null,
    unresolved: false,
    coords: null,
    cycle: "replay refused",
    held: null,
    accept: {},
    rebase: "x",
    selected: true,
    authors: [],
    hygiene: false,
    round_policy: {},
    patch: null,
    diff: null,
    observed: { source: "checkout", supplied: A, target: null },
    compared: { kind: "patch-changed", error: null },
  };
  return {
    locks: {
      lock: (lock, work) => {
        seen.push(`lock ${lock}`);
        try {
          return work();
        } finally {
          seen.push("unlock");
        }
      },
    },
    realpath: (file) => file,
    makedirs: (folder) => mkdirSync(folder, { recursive: true }),
    refresh: () => seen.push("refresh"),
    checkoutIdentity: () => [],
    refRows: () => [],
    entries: () => (
      seen.push("read"),
      ledgerEntries(path, { events: ["review-round", "self-review"], strict: true })
    ),
    shadowMatch: (_row, admitted) => admitted,
    turn: recorder({ checkout: null, context: {}, implementers: [], coverage: true }, calls).hooks,
    cap: capRecorder(state, calls).hooks,
    tail: {
      adjudications: () => [],
      evidence: () => undefined,
      manifest: () => ({}),
      ci: () => ({ failed: [], fixes: [] }),
    },
    redesignRounds: () => [],
    decorate: (row) => (seen.push("decorate"), row),
    admit: () => (seen.push("admit"), undefined),
    write: Object.assign(
      (row: Row, admit: () => string | undefined) => (seen.push("write"), writer(path)(row, admit)),
      {
        check: () => (seen.push("check"), writer(path).check()),
      },
    ),
    ...overrides,
  };
}

// Another process's writer: it tries the ledger's writers' lock once. Busy, it exits 0. Free, it
// appends its row (if any) under the lock, as an interleaved writer would, and exits 1.
const PROBE = `import { appendFileSync } from "node:fs";
import { tryLockDb } from ${JSON.stringify(new URL("../shared/lock-db.ts", import.meta.url).href)};
const [lock, ledger, row] = process.argv.slice(1);
const held = tryLockDb(lock);
if (held === undefined) process.exit(0);
if (row !== "") appendFileSync(ledger, row + "\\n");
held.release();
process.exit(1);`;

/** Whether another process finds the writers' lock of `path` busy; the spawn timeout bounds it. */
function busy(path: string, row = ""): boolean {
  const lock = `${path}.write.lock.sqlite`;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", PROBE, "--", lock, path, row],
    {
      stdio: ["ignore", "ignore", "inherit"],
      timeout: PROCESS_HANG_TIMEOUT_MS,
    },
  );
  if (child.status !== 0 && child.status !== 1)
    throw new Error(`the lock probe ended with ${String(child.error ?? child.signal)}`);
  return child.status === 0;
}

void test("the reviews lock is the first lock taken, and only the write takes the ledger's writers' lock", () => {
  const path = ledger();
  const seen: string[] = [];
  const base = ports(path, seen);
  // The turn holds no writers' lock when it takes the reviews lock, so it never waits for the
  // reviews lock while a writer waits for it.
  const free = recordReview(input(path, self), {
    ...base,
    locks: {
      lock: (lock, work) => {
        assert.equal(busy(path), false, "the writers' lock is free when the reviews lock is taken");
        return (base.locks ?? assert.fail("the ports take the reviews lock")).lock(lock, work);
      },
    },
  });
  assert.equal(free.kind, "recorded");
  const steps = ["refresh", "write", "admit", "unlock"];
  // a2b-r1 F1 and a2b-r2 F2: the writer's check and one lockless read come first, for what defers.
  assert.deepEqual(seen.slice(0, 3), ["check", "read", "decorate"]);
  assert.equal(seen[3], `lock ${path}.reviews.lock.sqlite`);
  assert.deepEqual(seen.slice(4), steps);
  const [line] = readFileSync(path, "utf8").split("\n");
  assert.equal((JSON.parse(line ?? "") as Row).host_id, "host-1");
});

void test("the reviews lock is named from the ledger's real path, as Python's realpath names it", () => {
  const path = ledger();
  const alias = join(temp, `link-${made++}`);
  symlinkSync(dirname(path), alias);
  const linked = join(alias, "ledger.jsonl");
  const seen: string[] = [];
  const turn = recordReview(
    input(linked, self),
    ports(linked, seen, { realpath: (file) => realpathSync(file) }),
  );
  assert.equal(turn.kind, "recorded");
  assert.deepEqual(seen.slice(0, 3), ["check", "read", "decorate"]);
  assert.equal(seen[3], `lock ${path}.reviews.lock.sqlite`);
});

void test("the admission runs inside the writers' lock, so no writer comes between it and the row", () => {
  const path = ledger();
  const seen: string[] = [];
  const implementation = JSON.stringify({ event: "implementation", repo: "x", ref: "main" });
  const verdicts: boolean[] = [];
  // Python runs validate_effect inside commit's writers' lock (#1627 r1 F1): a writer that tries to
  // append between the admission and the row finds the lock busy.
  const answer = recordReview(input(path, self), {
    ...ports(path, seen),
    admit: () => (seen.push("admit"), verdicts.push(busy(path, implementation)), undefined),
  });
  assert.equal(answer.kind, "recorded");
  assert.deepEqual(verdicts, [true], "no other writer can take the lock after the admission");
  const rows = readFileSync(path, "utf8").trimEnd().split("\n");
  assert.deepEqual(
    rows.map((line) => (JSON.parse(line) as Row).event),
    ["self-review"],
  );
});

void test("the row's bytes land while the writers' lock is held", () => {
  const path = ledger();
  const inode = statSync(path).ino;
  const verdicts: boolean[] = [];
  const original = fs.writeSync;
  // The store's write point (#1627 r2 F4-F6): every write to the ledger probes the lock first.
  fs.writeSync = (fd: number, ...rest: unknown[]) => {
    if (fs.fstatSync(fd).ino === inode) verdicts.push(busy(path));
    return (original as (...args: unknown[]) => number)(fd, ...rest);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(recordReview(input(path, self), ports(path, [])).kind, "recorded");
  } finally {
    fs.writeSync = original;
    syncBuiltinESMExports();
  }
  assert.ok(verdicts.length > 0, "the row goes through the store's write point");
  assert.deepEqual(
    [...new Set(verdicts)],
    [true],
    "no other writer can take the lock while it writes",
  );
  assert.equal(readFileSync(path, "utf8").split("\n").length, 2);
});

void test("an admission that throws writes nothing and frees the writers' lock", () => {
  const path = ledger();
  const failing = () => {
    throw new Error("the router failed");
  };
  assert.throws(
    () => recordReview(input(path, self), { ...ports(path, []), admit: failing }),
    Defer,
  );
  assert.equal(readFileSync(path, "latin1"), "");
  assert.equal(busy(path), false);
});

void test("an admission hold returns before the write and leaves the ledger as it was", () => {
  const path = ledger([{ ...self, run_id: "s0" }]);
  const before = readFileSync(path, "latin1");
  const seen: string[] = [];
  const answer = recordReview(input(path, self), {
    ...ports(path, seen),
    admit: () => (seen.push("admit"), "hold: the identity snapshot changed; rerun review-round"),
  });
  assert.deepEqual(answer, {
    kind: "invalid",
    message: "hold: the identity snapshot changed; rerun review-round",
  });
  assert.deepEqual(seen.slice(-4), ["refresh", "write", "admit", "unlock"]);
  assert.equal(readFileSync(path, "latin1"), before);
});

void test("a deferred turn leaves the ledger intact", () => {
  const path = ledger([{ ...round, run_id: "r0", result: "findings" }]);
  const before = readFileSync(path, "latin1");
  const adjudicated = () => [{ adjudication_id: "a1" }];
  const cases: [Row, Partial<RecordPorts>, string][] = [
    [{ ...self, _candidate: true }, {}, "a staged self-review"],
    [{ ...self, event: "other" }, {}, "an event other than a review turn"],
    [
      round,
      { tail: { ...ports(path, []).tail, adjudications: adjudicated } },
      "adjudicated rounds need the adjudication records",
    ],
    [{ ...round, note: 0.5 }, {}, "a review row holds a float or an integer past 2**53"],
    [{ ...round, note: -0 }, {}, "a review row holds a float or an integer past 2**53"],
    [{ ...round, ref: 7 }, {}, "a turn key that is not a string"],
  ];
  for (const [record, overrides, message] of cases) {
    const seen: string[] = [];
    const run = () => recordReview(input(path, record), ports(path, seen, overrides));
    assert.throws(run, (error) => error instanceof Defer && error.message === message, message);
    assert.equal(seen.at(-1), record.note !== undefined ? "unlock" : "read");
    assert.equal(seen.includes("write"), record.note !== undefined, message);
    assert.equal(readFileSync(path, "latin1"), before);
  }
});

void test("the store's writer runs `ready` under its writers' lock with the ledger open, after every check that defers, right before the row's bytes (b4i-r1 F2)", () => {
  // A ledger not yet created: `ready` finds it open, and empty.
  const path = join(dirname(ledger()), "fresh.jsonl");
  const seen: string[] = [];
  const admit = () => (seen.push("admit"), undefined);
  const ready = () => void seen.push(`ready ${busy(path)} ${readFileSync(path).length}`);
  assert.equal(writer(path)(self, admit, ready), undefined);
  assert.deepEqual(seen, ["admit", "ready true 0"]);
  assert.equal(readFileSync(path, "utf8").split("\n").length, 2);
  // A host without an identity and a hold never get there.
  const never = () => assert.fail("ready ran before the writer could still defer or hold");
  const unknown = reviewWriter(ledger(), NO_ASSETS, { env: {}, skillVersion: "1.2.3" });
  assert.throws(() => unknown(self, admit, never), Defer);
  // A ledger at ROTATE_BYTES rotates under the lock, as Python's does, and `ready` finds it empty.
  const full = ledger();
  writeFileSync(full, Buffer.alloc(2 * 1024 * 1024, 0x0a));
  const rotated: string[] = [];
  const empty = () => void rotated.push(`ready ${readFileSync(full).length}`);
  assert.equal(writer(full)(self, admit, empty), undefined);
  assert.deepEqual(rotated, ["ready 0"]);
  assert.equal(statSync(`${full}.archive-0000000000000001`).size, 2 * 1024 * 1024);
  assert.equal(
    writer(ledger())(self, () => "held", never),
    "held",
  );
  // What `ready` raises is not a deferral: the lines it printed are out.
  const failed = new Error("print failed");
  const raising = () => {
    throw failed;
  };
  assert.throws(
    () => writer(ledger())(self, admit, raising),
    (error) => error === failed,
  );
});

/** A ledger at ROTATE_BYTES, where Python rotates. */
function fullLedger(): string {
  const path = ledger();
  writeFileSync(path, Buffer.alloc(2 * 1024 * 1024, 0x0a));
  return path;
}

/** Runs `work` while `fs.fsyncSync` fails on the descriptors `failing` picks. */
function failingSync<T>(failing: (fd: number) => boolean, work: () => T): T {
  const original = fs.fsyncSync;
  fs.fsyncSync = (fd: number) => {
    if (failing(fd)) throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
    original(fd);
  };
  syncBuiltinESMExports();
  try {
    return work();
  } finally {
    fs.fsyncSync = original;
    syncBuiltinESMExports();
  }
}

void test("a rotation that fails after its rename is an AppendFailed, never a deferral; before the rename it defers (rw-r1 F1)", () => {
  const admit = () => undefined;
  // The folder's sync fails once the full ledger is the first archive: Python's _rotate_locked
  // raises the OSError there, and the round reports the ledger's access.
  const renamed = fullLedger();
  const appendFailed = (error: unknown) =>
    error instanceof Error &&
    !(error instanceof Defer) &&
    error.constructor.name === "AppendFailed" &&
    error.message.includes("EIO");
  const folder = (fd: number) => fs.fstatSync(fd).isDirectory();
  assert.throws(() => failingSync(folder, () => writer(renamed)(self, admit)), appendFailed);
  assert.equal(statSync(`${renamed}.archive-0000000000000001`).size, 2 * 1024 * 1024);
  assert.equal(existsSync(renamed), false);
  // The rotation made the new active file, and the folder's sync for it fails: still AppendFailed.
  const remade = fullLedger();
  const archived = `${remade}.archive-0000000000000001`;
  const durable = reviewWriter(remade, NO_ASSETS, {
    env: { AO_HOST_ID: "host-1" },
    skillVersion: "1.2.3",
  });
  const remadeFolder = (fd: number) => folder(fd) && existsSync(archived) && existsSync(remade);
  assert.throws(() => failingSync(remadeFolder, () => durable(self, admit)), appendFailed);
  assert.equal(statSync(archived).size, 2 * 1024 * 1024);
  assert.equal(readFileSync(remade).length, 0);
  // The full ledger's own sync fails before the rename: nothing changed, so the write defers.
  const kept = fullLedger();
  const file = (fd: number) => fs.fstatSync(fd).isFile();
  assert.throws(() => failingSync(file, () => writer(kept)(self, admit)), Defer);
  assert.equal(readFileSync(kept).length, 2 * 1024 * 1024);
  assert.deepEqual(
    readdirSync(dirname(kept)).filter((name) => name.includes(".archive-")),
    [],
  );
});

void test("what the store defers on under its writers' lock defers before that lock's file exists: a ledger due to rotate beside a rollup, a ledger that is not a plain file (rw-r1 F2)", () => {
  const rolled = fullLedger();
  writeFileSync(`${rolled}.rollup`, "");
  const target = ledger();
  const linked = join(dirname(target), "linked.jsonl");
  symlinkSync(target, linked);
  for (const path of [rolled, linked]) {
    const listed = readdirSync(dirname(path)).sort();
    assert.throws(() => writer(path).check(), Defer, path);
    assert.throws(() => writer(path)(self, () => assert.fail("admitted")), Defer, path);
    assert.throws(() => recordReview(input(path, self), ports(path, [])), Defer, path);
    assert.deepEqual(readdirSync(dirname(path)).sort(), listed, path);
  }
  // A ledger below the rotation size, or under `rotate_bytes: 0`, does not rotate, so a rollup
  // beside it defers nothing.
  const never = fullLedger();
  writeFileSync(`${never}.rollup`, "");
  const zero = new Map([["ledger", new Map([["rotate_bytes", 0]])]]);
  const unrotated = reviewWriter(
    never,
    { map: new Map([["preferences", zero]]), text: "" },
    {
      env: { AO_HOST_ID: "host-1" },
      skillVersion: "1.2.3",
      durable: false,
    },
  );
  assert.equal(unrotated.check(), undefined);
  assert.equal(
    unrotated(self, () => undefined),
    undefined,
  );
  assert.equal(readFileSync(never).length > 2 * 1024 * 1024, true);
  assert.equal(existsSync(`${never}.archive-0000000000000001`), false);
  const small = ledger();
  writeFileSync(`${small}.rollup`, "");
  assert.equal(writer(small).check(), undefined);
  assert.equal(
    writer(small)(self, () => undefined),
    undefined,
  );
  assert.equal(readFileSync(small, "utf8").split("\n").length, 2);
});

void test("the store's writer defers on storage it does not mirror, split or ordered ledgers", () => {
  const path = ledger();
  const split = new Map([["preferences", new Map([["ledger", new Map([["layout", "split"]])]])]]);
  const assets = { map: split, text: "" };
  const splitting = reviewWriter(path, assets, {
    env: { AO_HOST_ID: "host-1" },
    skillVersion: "1.2.3",
  });
  assert.throws(() => splitting.check(), Defer);
  assert.throws(() => splitting({ event: "review-round" }, () => assert.fail("admitted")), Defer);
  writeFileSync(`${path}.order`, "");
  const pass = () => undefined;
  assert.throws(() => writer(path)({ event: "review-round" }, pass), Defer);
  assert.equal(readFileSync(path, "latin1"), "");
  const host = ledger();
  const unknown = reviewWriter(host, NO_ASSETS, { env: {}, skillVersion: "1.2.3" });
  assert.throws(() => unknown({}, pass), Defer);
});

void test("the lockless read reports a read error before locking (a2b-r1 F1)", () => {
  // A ledger whose folder does not exist yet: the lockless read finds no rows before the folder.
  const fresh = join(temp, `fresh-${made++}`, "ledger.jsonl");
  const seen: string[] = [];
  assert.equal(recordReview(input(fresh, self), ports(fresh, seen)).kind, "recorded");
  assert.deepEqual(seen.slice(0, 3), ["check", "read", "decorate"]);
  assert.equal(seen[3], `lock ${fresh}.reviews.lock.sqlite`);
  // A review row without adjudication IDs defers nothing.
  const empty = ledger([{ ...round, run_id: "r0", adjudication_ids: [] }]);
  assert.equal(recordReview(input(empty, self), ports(empty, [])).kind, "recorded");
  // The read error stops preparation before acquisition.
  const failing = ledger();
  const order: string[] = [];
  let reads = 0;
  const failed = ports(failing, order, {
    entries: () => {
      order.push(`read ${++reads}`);
      throw new LedgerAccessError("the ledger cannot be read");
    },
  });
  assert.throws(() => recordReview(input(failing, self), failed), LedgerAccessError);
  assert.deepEqual(order, ["check", "read 1"]);
});

void test("the writer's check defers on what defers its write and needs no row, before any lock or file (a2b-r2 F2)", () => {
  const seal = { env: { AO_HOST_ID: "host-1" }, skillVersion: "1.2.3" };
  const check = (
    path: string,
    env: Parameters<typeof reviewWriter>[2] = seal,
    assets = NO_ASSETS,
  ) => reviewWriter(path, assets, env).check();
  // A ledger whose folder does not exist yet: only the skill version and the host are checked.
  const fresh = join(temp, `fresh-${made++}`, "ledger.jsonl");
  assert.equal(check(fresh), undefined);
  assert.equal(check(ledger()), undefined);
  assert.throws(() => check(fresh, { ...seal, env: {} }), Defer);
  const state = join(temp, "review-writer-state");
  mkdirSync(join(state, "agent-orchestration"), { recursive: true });
  writeFileSync(join(state, "agent-orchestration", "host-id"), "");
  assert.throws(() => check(fresh, { ...seal, env: { XDG_STATE_HOME: state } }), Defer);
  const version = { message: "the skill version needs Python" };
  assert.throws(() => check(fresh, { ...seal, skillVersion: "dev" }), version);
  // Ledger preferences the append does not mirror defer too: a key outside its list, a split
  // layout, a harness overlay.
  const preferences = (storage: Map<string, unknown>) => ({
    map: new Map([["preferences", new Map([["ledger", storage]])]]),
    text: "",
  });
  for (const assets of [
    preferences(new Map([["optimistic_attempts", 3]])),
    preferences(new Map([["layout", "split"]])),
    {
      map: new Map([
        [
          "harnesses",
          new Map([["h", new Map([["preferences", new Map([["ledger", new Map()]])]])]]),
        ],
      ]),
      text: "",
    },
  ])
    assert.throws(() => check(fresh, seal, assets), Defer, JSON.stringify([...assets.map.keys()]));
  // The assets' own rotation size passes.
  assert.equal(check(fresh, seal, preferences(new Map([["rotate_bytes", 25_000_000]]))), undefined);
  assert.equal(existsSync(dirname(fresh)), false);
  // A split or ordered ledger defers as its write would, and stays as it was.
  const ordered = ledger();
  writeFileSync(`${ordered}.order`, "");
  const usage = ledger();
  writeFileSync(`${usage}.usage.jsonl`, "");
  for (const path of [ordered, usage]) {
    const before = readFileSync(path);
    assert.throws(() => check(path), Defer, path);
    assert.deepEqual(readFileSync(path), before, path);
    assert.deepEqual(readdirSync(dirname(path)).sort(), [basename(path), ...extra(path)], path);
  }
  // A ledger at the rotation size passes and stays as it was: the write rotates it under its
  // writers' lock, as Python's does.
  const full = ledger();
  writeFileSync(full, Buffer.alloc(2 * 1024 * 1024, 0x0a)); // ROTATE_BYTES, where Python rotates
  assert.equal(check(full), undefined);
  assert.equal(readFileSync(full).length, 2 * 1024 * 1024);
  assert.deepEqual(readdirSync(dirname(full)), [basename(full)]);
  // A failure outside the store's own deferrals defers too, as the write's does.
  const file = ledger();
  assert.throws(() => check(join(file, "ledger.jsonl")), Defer);
});

/** The files a case put beside its ledger. */
const extra = (path: string): string[] =>
  [".order", ".usage.jsonl"]
    .map((suffix) => `${basename(path)}${suffix}`)
    .filter((name) => existsSync(join(dirname(path), name)));

void test("a turn whose write the writer's check defers takes no lock and reads nothing (a2b-r2 F2)", () => {
  const path = ledger();
  const seen: string[] = [];
  const unknown = reviewWriter(path, NO_ASSETS, { env: {}, skillVersion: "1.2.3" });
  const deferring = ports(path, seen, { write: unknown });
  assert.throws(() => recordReview(input(path, self), deferring), Defer);
  assert.deepEqual(seen, []);
  assert.equal(existsSync(`${path}.reviews.lock.sqlite`), false);
  // Assets the append does not mirror defer the same way, in a folder not created yet.
  const fresh = join(temp, `fresh-${made++}`, "ledger.jsonl");
  const split = new Map([["preferences", new Map([["ledger", new Map([["layout", "split"]])]])]]);
  const env = { env: { AO_HOST_ID: "host-1" }, skillVersion: "1.2.3" };
  const storing = ports(fresh, seen, { write: reviewWriter(fresh, { map: split, text: "" }, env) });
  assert.throws(() => recordReview(input(fresh, self), storing), Defer);
  assert.deepEqual(seen, []);
  assert.equal(existsSync(dirname(fresh)), false);
});

void test("a truncation or replacement while waiting discards the old review view", () => {
  for (const replace of [false, true]) {
    const path = ledger([self]);
    const seen: string[] = [];
    let first = true;
    const result = recordReview(
      input(path, self),
      ports(path, seen, {
        locks: {
          lock: (_lock, work) => {
            if (first) {
              first = false;
              if (replace) fs.renameSync(ledger([{ ...self, run_id: "s2" }]), path);
              else fs.truncateSync(path);
            }
            seen.push("lock");
            return work();
          },
        },
      }),
    );
    assert.ok(result.kind === "recorded" && result.written);
    assert.equal(result.n, replace ? 2 : 1);
    assert.deepEqual(seen.slice(0, 6), ["check", "read", "lock", "read", "decorate", "lock"]);
  }
});
