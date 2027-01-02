import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { sqliteReceipts } from "./idempotency-sqlite.ts";
import { fileFlock } from "./idempotency-store.ts";
import {
  assertAllBlocked,
  assertLikePython,
  atSecondRow,
  codes,
  DEFER,
  files,
  log,
  makeBox,
  mutate,
  query,
  reset,
  row,
  runAll,
  runPython,
  runTs,
  type Box,
  type Prepare,
} from "./rpc-parity.fixture.ts";
import { beforeEffects, effectCount } from "./slice-router/wrote.ts";

// Friction rows with a key in a batch (#3528). Each call is judged on its receipt store before the
// first step runs, and nothing is made for that.
const REFUSED = -32000;
const nothing: Prepare = () => {};
const keyed = (id: unknown, key = "k", ...flags: string[]) =>
  mutate(id, "log", [...row, ...flags, "--idempotency-key", key]);
const other = (id: unknown) =>
  mutate(id, "log", [...row, "--idempotency-key", "k"].with(5, "another note"));
const severity = (id: number) => query(id, "severity");

const store = ({ config }: Box) => join(config, ".idempotency");
const named = (key = "k") => createHash("sha256").update(key).digest("hex");
const receipt = (box: Box) => join(store(box), named() + ".json");
/** The stored receipt, with another text. */
const rewritten =
  (edit: (text: string) => string): Prepare =>
  (box) =>
    fs.writeFileSync(receipt(box), edit(fs.readFileSync(receipt(box), "utf8")));
const instead =
  (make: (path: string) => void): Prepare =>
  (box) => {
    fs.rmSync(receipt(box));
    make(receipt(box));
  };
const expired: Prepare = (box) => fs.utimesSync(receipt(box), 1e9, 1e9);
/** Expired, in a store that is due for cleaning. */
const unswept: Prepare = (box) => {
  expired(box);
  fs.rmSync(join(store(box), ".sweep"));
};
const brokenLedgerLock: Prepare = ({ ledger }) =>
  fs.writeFileSync(ledger + ".write.lock.sqlite", "bad".repeat(300), { mode: 0o600 });
const closed =
  (at: (box: Box) => string): Prepare =>
  (box) =>
    fs.chmodSync(at(box), 0o500);
const assets =
  (text: string): Prepare =>
  ({ config }) =>
    fs.appendFileSync(join(config, "assets.yaml"), text);
const lockFolder =
  (name: string): Prepare =>
  (box) =>
    fs.mkdirSync(join(store(box), name), { recursive: true });

const answers = (first: unknown, second: unknown) => [
  [1, first],
  [2, second],
];
const both = answers(undefined, undefined);

type Cases = Record<string, readonly [prepare: Prepare, batch: unknown[], seen?: unknown[]]>;
/** A prepared box for each case. `stored` ones have run `keyed(1)` in Python first. */
function prepared(t: TestContext, cases: Cases, stored: boolean) {
  const made = Object.entries(cases).map(([name, [prepare, batch, seen]]) => {
    const box = makeBox(t);
    reset(box, nothing);
    return { name, box, prepare, batch, seen };
  });
  if (stored) {
    const first = made.map(({ box }) => [box, [keyed(1)]] as const);
    for (const stdout of runAll(first, { engine: "python" }).replies)
      assert.deepEqual(codes({ stdout }), [[1, undefined]]);
  }
  for (const { box, prepare } of made) prepare(box);
  return made;
}

/** One worker of each engine answers every case with the same reply and files. */
function assertAllLikePython(t: TestContext, cases: Cases, stored: boolean): void {
  const [python, ts] = ["python", "ts"].map((engine) => {
    const made = prepared(t, cases, stored);
    const { stderr, replies } = runAll(
      made.map(({ box, batch }) => [box, batch]),
      { engine },
    );
    const left = made.map(({ box }) =>
      files(box.root).map((line) => line.replaceAll(box.root, "ROOT")),
    );
    return { stderr, replies, left };
  });
  for (const [at, [name, [, , seen]]] of Object.entries(cases).entries()) {
    assert.equal(ts?.replies[at], python?.replies[at], name);
    assert.deepEqual(ts?.left[at], python?.left[at], name);
    assert.deepEqual(codes({ stdout: ts?.replies[at] ?? "" }), seen, name);
  }
  assert.deepEqual([ts?.stderr, python?.stderr], ["", ""]);
}

const history = query(1, "history", "--last", "1");
const FIRST: Cases = {
  "before a row": [nothing, [keyed(1), log(2)], both],
  "after a row": [nothing, [log(1), keyed(2)], both],
  "after a query": [nothing, [history, keyed(2)], both],
  "before severity": [nothing, [keyed(1), severity(2)], both],
  "two keys": [nothing, [keyed(1), keyed(2, "other")], both],
  "the same call twice": [nothing, [keyed(1), keyed(2)], both],
  "one key for two calls": [nothing, [keyed(1), other(2)], answers(undefined, REFUSED)],
  "without an id, and with a null one": [
    nothing,
    [keyed(undefined), log(2), keyed(null, "other")],
    [
      [2, undefined],
      [null, undefined],
    ],
  ],
  "a file for a store": [
    (at) => fs.writeFileSync(store(at), "x"),
    [log(1), keyed(2)],
    answers(undefined, REFUSED),
  ],
  "a folder for the lock of the key": [
    lockFolder("lock-" + named().slice(0, 3)),
    [log(1), keyed(2)],
    answers(undefined, REFUSED),
  ],
  "a folder for the lock of the sweep": [
    lockFolder(".sweep.lock"),
    [log(1), keyed(2)],
    answers(undefined, REFUSED),
  ],
  "a key that is too long": [
    nothing,
    [log(1), keyed(2, "k".repeat(129))],
    answers(undefined, REFUSED),
  ],
  "a closed folder": [
    closed(({ config }) => config),
    [keyed(1), severity(2)],
    answers(REFUSED, undefined),
  ],
  "no host id": [
    ({ root }) => fs.rmSync(join(root, "home/.local"), { recursive: true }),
    [keyed(1), log(2)],
    both,
  ],
  "durable receipts": [assets("  daemon:\n    durability: on\n"), [log(1), keyed(2)], both],
  "a ledger that each row rotates": [
    assets("  ledger:\n    rotate_bytes: 1\n"),
    [log(1), keyed(2), keyed(3, "other")],
    [...both, [3, undefined]],
  ],
};
const interrupted = rewritten((text) => `${text.split(', "streams"')[0]?.split(', "result"')[0]}}`);
const failed = rewritten((text) => text.replace('"status": 0', '"status": 3'));
const STORED: Cases = {
  "a stored success": [nothing, [log(1), keyed(2)], both],
  "a ledger lock that is none": [brokenLedgerLock, [keyed(1), severity(2)], both],
  "a closed folder": [closed(({ config }) => config), [keyed(1), severity(2)], both],
  "a closed store": [closed(store), [log(1), keyed(2)], both],
  "another key in a closed store": [
    closed(store),
    [log(1), keyed(2, "other")],
    answers(undefined, REFUSED),
  ],
  "a receipt of another call": [nothing, [other(1), log(2)], answers(REFUSED, undefined)],
  "an expired receipt": [expired, [keyed(1), log(2)], both],
  "an expired receipt in a store that is due for cleaning": [unswept, [log(1), keyed(2)], both],
  "the expired receipt of another key": [unswept, [log(1), keyed(2, "other")], both],
  "an interrupted call": [interrupted, [keyed(1), log(2)], answers(REFUSED, undefined)],
  "a stored failure": [failed, [keyed(1), log(2)], both],
  "a receipt that is not JSON": [
    rewritten(() => "{"),
    [log(1), keyed(2)],
    answers(undefined, REFUSED),
  ],
  "an expired folder for a receipt, in a store that is due for cleaning": [
    (box) => {
      instead((path) => fs.mkdirSync(path))(box);
      unswept(box);
    },
    [log(1), keyed(2, "other")],
    answers(undefined, REFUSED),
  ],
  "a receipt that is a folder": [
    instead((path) => fs.mkdirSync(path)),
    [log(1), keyed(2)],
    answers(undefined, REFUSED),
  ],
};

void test("a first call with a key answers in a batch like Python, with the same files", (t) => {
  assertAllLikePython(t, FIRST, false);
  const box = makeBox(t);
  const [prepare, batch] = FIRST["after a row"] ?? assert.fail();
  assertLikePython(box, prepare, batch, "with Python blocked");
});

void test("a stored receipt answers in a batch like Python, with the same files", (t) => {
  assertAllLikePython(t, STORED, true);
});

void test("a batch whose row with a key is Python's makes nothing", (t) => {
  const flags = (...argv: string[]) => mutate(2, "log", [...row, ...argv]);
  const first: Cases = {
    "a first call beside a ledger lock that is none": [brokenLedgerLock, [severity(1), keyed(2)]],
    "a link for a store": [
      (at) => {
        fs.mkdirSync(join(at.root, "elsewhere"));
        fs.symlinkSync(join(at.root, "elsewhere"), store(at));
      },
      [log(1), keyed(2)],
    ],
    "no folder for the store": [
      ({ root }) => fs.rmSync(join(root, "home/.config"), { recursive: true }),
      [log(1), keyed(2)],
    ],
    "two keys on one row": [nothing, [log(1), keyed(2, "k", "--idempotency-key", "other")]],
    "an empty key": [nothing, [log(1), keyed(2, "")]],
    "a key after a flag without a value": [
      nothing,
      [log(1), flags("--unlinked", "--idempotency-key=k")],
    ],
    "a clock": [nothing, [log(1), keyed(2, "k", "--now", "2026-12-31T10:00:00Z")]],
    "a ledger of its own": [nothing, [log(1), keyed(2, "k", "--ledger", "x.jsonl")]],
    "a key for a command that writes elsewhere": [
      nothing,
      [log(1), mutate(2, "item", "p a --state x --idempotency-key k".split(" "))],
    ],
    "a key for severity": [nothing, [log(1), mutate(2, "severity", ["--idempotency-key", "k"])]],
  };
  const huge = rewritten((text) => text.replace('"status": 0', '"status": 99999999999999999999'));
  const stored: Cases = {
    "an expired receipt beside a ledger lock that is none": [
      (box) => (unswept(box), brokenLedgerLock(box)),
      [severity(1), keyed(2)],
    ],
    "a stored success before a row that is Python's": [brokenLedgerLock, [keyed(1), log(2)]],
    "a receipt behind a link to nothing": [
      instead((path) => fs.symlinkSync("gone", path)),
      [log(1), keyed(2)],
    ],
    "a stored status that JavaScript cannot hold": [huge, [log(1), keyed(2)]],
    "an expired receipt that only Python parses, in a store that is due for cleaning": [
      (box) => {
        rewritten(() => "[".repeat(3000) + "]".repeat(3000))(box);
        unswept(box);
      },
      [log(1), keyed(2, "other")],
    ],
    "a first call before that status": [huge, [keyed(1, "other"), keyed(2)]],
  };
  // Every state that TypeScript answers, before a row that is Python's whatever the store holds.
  const last = log("last", "--ref", "https://example.test/item");
  const judged = [...prepared(t, FIRST, false), ...prepared(t, STORED, true)];
  assertAllBlocked([
    ...prepared(t, first, false),
    ...prepared(t, stored, true),
    ...judged.map(({ name, box, batch }) => ({ name, box, batch: [...batch, last] })),
  ]);
});

void test("a change after the first row leaves no second answer to a key", (t) => {
  const box = makeBox(t);
  const { ledger } = box;
  for (const [receipts, batch] of [
    [log(1), keyed(2), severity(3)],
    [keyed(1), log(2), severity(3)],
  ].entries()) {
    const same = atSecondRow(box, `cp ${ledger} copy`);
    reset(box, nothing);
    const python = runPython(box, batch, same);
    reset(box, nothing);
    assert.deepEqual(runTs(box, batch, same), python);
    const moved = atSecondRow(box, `mv ${ledger} moved && mkdir ${ledger}`);
    for (const veto of ["open", "context"] as const) {
      reset(box, nothing);
      const run = runTs(box, batch, veto === "open" ? moved : { ...moved, veto });
      // The first row stays, Python does not get the batch, and only the call that ran has a receipt.
      assert.deepEqual(codes(run), [
        [1, undefined],
        [2, -32603],
        [3, undefined],
      ]);
      const seen = run.files.join("\n");
      assert.equal(seen.split('"event":"friction"').length - 1, 1);
      assert.equal(seen.split(".idempotency/IDID.json").length - 1, receipts, seen);
    }
  }
  // A replay changes nothing: the batch still goes to Python, which replays it too.
  const late = atSecondRow(box, `mv ${ledger} moved && mkdir ${ledger}`);
  reset(box, (at) => void runPython(at, keyed(1)));
  assert.equal(runTs(box, [keyed(1), log(2)], late).stdout, DEFER);
});

void test("the check ahead of a batch makes no store, and a receipt counts as an effect", (t) => {
  const box = makeBox(t);
  reset(box, nothing);
  const call = (backend: typeof fileFlock, status: number, options = {}) =>
    backend(
      store(box),
      `status ${status}`,
      7,
      { fingerprint: "f", ledger: box.ledger },
      () => ({ result: { status, stdout: "", stderr: "" }, streams: [], files: [] }),
      options,
    );
  const before = fs.readdirSync(box.config);
  for (const backend of [fileFlock, sqliteReceipts]) {
    assert.equal(
      beforeEffects(() => call(backend, 1) ?? "Python"),
      undefined,
    );
    assert.deepEqual(fs.readdirSync(box.config), before);
  }
  const left = beforeEffects(() => call(fileFlock, 1, { admit: () => false }) ?? "Python");
  assert.equal(left, "Python");
  const ran = { result: { status: 1, stdout: "", stderr: "" } };
  const start = effectCount();
  assert.deepEqual(call(fileFlock, 1), ran);
  const done = effectCount();
  assert.ok(done > start);
  assert.deepEqual(call(fileFlock, 1), ran);
  assert.equal(effectCount(), done);
  // The check of a stored success takes its lock, so it is not even begun.
  call(fileFlock, 0);
  const revalidate = () => assert.fail("a gate is checked ahead of a batch");
  assert.equal(
    beforeEffects(() => call(fileFlock, 0, { revalidate }) ?? "Python"),
    undefined,
  );
});
