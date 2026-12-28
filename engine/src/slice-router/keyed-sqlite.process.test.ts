import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  bodies,
  call,
  host,
  keyed,
  lock,
  python,
  query,
  start,
  update,
} from "../../tooling/tests/keyed-sqlite-fixture.ts";
import {
  assets,
  effects,
  flags,
  frame,
  home,
  key,
  log,
  parse,
  read,
  receipt,
  root,
  run as rpc,
  state,
} from "../../tooling/tests/rpc-key-fixture.ts";
import { sqliteReceipts } from "../idempotency-sqlite.ts";
import { receiptBackend, fileFlock } from "../idempotency-store.ts";

const plan = join(state, "plans", "harvest.md");
const edit = ["item", "harvest", "item-7", "--state", "in progress", "--note", "recogido otoño"];
const friction = ["log", ...flags];

for (const args of [friction, edit])
  void test(`${args[0]}: a fresh call runs once, and a retry replays it`, async () => {
    unlinkSync(plan + ".dispatch.json");
    const first = await call(keyed(args));
    assert.equal(first.status, 0, first.stdout + first.stderr);
    for (const path of [root, lock]) assert.equal(statSync(path).mode & 0o777, 0o600);
    const before = host();
    assert.deepEqual(await call(keyed(args)), first);
    assert.deepEqual(host(), before);
    assert.equal(effects(), args === friction ? 1 : 0);
  });

void test("a SQLite row holds the bytes of the file-flock receipt", async () => {
  unlinkSync(plan + ".dispatch.json");
  const original = read(plan);
  assert.equal((await call(keyed(edit))).status, 0);
  const [body] = bodies();
  rmSync(root);
  writeFileSync(plan, original);
  assert.equal((await call(keyed(edit), { AO_IDEMPOTENCY_BACKEND: "file-flock" })).status, 0);
  assert.equal(read(receipt()), body);
});

void test("other arguments conflict, and another key runs", async () => {
  await call(keyed(friction));
  const before = host();
  const other = friction.map((arg) => (arg === "one line" ? "different" : arg));
  const refused = await call(keyed(other));
  assert.equal(refused.status, 1);
  assert.ok(refused.stdout.startsWith("action: reuse the original command"), refused.stdout);
  assert.deepEqual(host(), before);
  assert.equal((await call(keyed(other, "second"))).status, 0);
  assert.equal(effects(), 2);
});

void test("a recorded refusal replays", async () => {
  const args = keyed(["log", "--event", "friction"]);
  const first = await call(args);
  assert.equal(first.status, 1);
  assert.ok(first.stdout.includes("use a new --idempotency-key"));
  assert.deepEqual(await call(args), first);
  assert.equal(
    query(root, (db) => db.prepare("SELECT finished FROM receipts").get())?.["finished"],
    1,
  );
});

for (const phase of ["before", "after"])
  void test(`SIGKILL ${phase} the effect leaves a reservation that refuses the key`, async () => {
    const w = start(false, keyed(friction), { TEST_SQLITE_PHASE: phase });
    try {
      while (!w.out.stdout.includes("paused\n")) {
        assert.equal(w.child.exitCode, null, w.out.stdout + w.out.stderr);
        await delay(10);
      }
      assert.throws(() => query(lock, (db) => db.exec("BEGIN IMMEDIATE")), { errcode: 5 });
    } finally {
      w.child.kill("SIGKILL");
    }
    await w.closed;
    const count = phase === "after" ? 1 : 0;
    assert.equal(effects(), count);
    const [body = ""] = bodies();
    assert.equal(parse(body).result, undefined);
    const retry = await call(keyed(friction));
    assert.equal(retry.status, 1);
    assert.ok(retry.stdout.startsWith("action: inspect the interrupted"), retry.stdout);
    assert.deepEqual(bodies(), [body]);
    assert.equal(effects(), count);
    assert.equal((await call(keyed(friction, "fresh"))).status, 0);
  });

void test("processes racing for one key wait for the lock and run it once", async () => {
  await call(keyed(friction, "warm"));
  const holder = new DatabaseSync(lock);
  holder.exec("BEGIN IMMEDIATE");
  const racers = [1, 2, 3].map(() => start(false, keyed(friction)));
  try {
    if (process.platform === "linux")
      for (const { child, out } of racers) {
        const folder = `/proc/${child.pid}/fd`;
        const waits = () =>
          readdirSync(folder).some((fd) => {
            try {
              return readlinkSync(join(folder, fd)) === lock;
            } catch {
              return false;
            }
          });
        while (!waits()) {
          assert.equal(child.exitCode, null, out.stdout + out.stderr);
          await delay(5);
        }
      }
    assert.equal(effects(), 1);
  } finally {
    holder.close();
  }
  const [first, ...rest] = await Promise.all(racers.map(({ closed }) => closed));
  assert.equal(first?.status, 0, first?.stdout);
  for (const other of rest) assert.deepEqual(other, first);
  assert.equal(effects(), 2);
});

void test("SQLite and Python racing on a fresh host never both own the receipts", async () => {
  const pair = [start(false, keyed(friction)), start(true, keyed(friction))];
  const [node, other] = await Promise.all(pair.map(({ closed }) => closed));
  const sqlite = statSync(root).isFile();
  assert.equal(node?.status, sqlite ? 0 : 1, node?.stdout);
  assert.equal(other?.status === 0, !sqlite, other?.stdout);
  assert.equal(effects(), 1);
});

void test("Python and file-flock cannot write once SQLite owns the receipts", async () => {
  await call(keyed(friction));
  const before = host();
  for (const k of [key, "fresh"]) {
    const refused = await python(keyed(friction, k));
    assert.notEqual(refused.status, 0);
    const flock = await call(keyed(friction, k), { AO_IDEMPOTENCY_BACKEND: "file-flock" });
    assert.equal(flock.status, 1);
    assert.ok(flock.stdout.startsWith("action: set AO_IDEMPOTENCY_BACKEND=sqlite"), flock.stdout);
  }
  assert.deepEqual(host(), before);
});

void test("SQLite refuses a receipt directory, linked or not, and writes nothing", async () => {
  assert.equal((await python(keyed(friction))).status, 0);
  const check = async (says: string) => {
    const before = host();
    const refused = await call(keyed(friction));
    assert.equal(refused.status, 1);
    assert.ok(refused.stdout.startsWith(`action: ${says}`), refused.stdout);
    assert.deepEqual(host(), before);
  };
  await check("unset AO_IDEMPOTENCY_BACKEND and retry");
  renameSync(root, join(home, "moved"));
  symlinkSync(join(home, "moved"), root);
  await check("unset AO_IDEMPOTENCY_BACKEND and retry");
  assert.equal(effects(), 1);
});

const STORES: Record<string, () => void> = {
  "a file that is not a database": () =>
    writeFileSync(root, "not a database, only text\n", { mode: 0o600 }),
  "a database of another program": () => query(root, (db) => db.exec("CREATE TABLE other(a)")),
  "a newer schema": () => query(root, (db) => db.exec("PRAGMA user_version=2")),
  "a file others can read": () => writeFileSync(root, "", { mode: 0o644 }),
  "a dangling link": () => symlinkSync(join(home, "gone"), root),
};
for (const [label, build] of Object.entries(STORES))
  void test(`${label} is refused before the mutation`, async () => {
    build();
    const refused = await call(keyed(friction));
    assert.equal(refused.status, 1);
    assert.ok(refused.stdout.startsWith(`action: inspect ${root} before`), refused.stdout);
    assert.equal(effects(), 0);
  });

void test("an empty file from a killed first call becomes the store", async () => {
  writeFileSync(root, "", { mode: 0o600 });
  assert.equal((await call(keyed(friction))).status, 0);
  assert.equal(bodies().length, 1);
});

void test("an unusable lock is refused before the mutation", async () => {
  mkdirSync(lock);
  const refused = await call(keyed(friction));
  assert.equal(refused.status, 1);
  assert.ok(refused.stdout.startsWith(`action: check ${lock} and retry`), refused.stdout);
  assert.equal(effects(), 0);
});

void test("a damaged row is refused with the receipt's own line", async () => {
  await call(keyed(friction));
  for (const [body, says] of [
    ["{", "unreadable"],
    ['{"fingerprint": NaN}', "invalid"],
  ] as const) {
    update("UPDATE receipts SET body = ?", body);
    const refused = await call(keyed(friction));
    assert.equal(refused.status, 1);
    assert.ok(refused.stdout.startsWith(`action: inspect the ${says}`), refused.stdout);
  }
  assert.equal(effects(), 1);
});

void test("retention expires finished receipts and keeps reservations", async () => {
  await call(keyed(friction));
  await call(keyed(friction, "old"));
  const [body = ""] = bodies();
  const { fingerprint, ledger } = parse(body);
  update("UPDATE receipts SET written_ms = 1000");
  const pending = JSON.stringify({ fingerprint, ledger });
  update("INSERT INTO receipts VALUES ('pending', ?, 0, 1000)", pending);
  assert.equal((await call(keyed(friction))).status, 0);
  assert.equal(effects(), 3);
  assert.deepEqual(
    bodies().map((text) => parse(text).result !== undefined),
    [false, true],
  );
});

void test("durability: on syncs the store and replays", async () => {
  const setting = "preferences:\n  daemon:\n    durability: on";
  writeFileSync(assets, read(assets).replace("preferences:", setting));
  const first = await call(keyed(friction));
  assert.equal(first.status, 0, first.stdout);
  assert.deepEqual(await call(keyed(friction)), first);
  assert.equal(effects(), 1);
});

void test("a form only Python runs is refused with the store in place", async () => {
  // The log handler defers a note with a URL after the key is locked.
  const linked = friction.map((arg) => (arg === "one line" ? "https://example.invalid/x" : arg));
  const refused = await call(keyed(linked));
  assert.equal(refused.status, 1);
  assert.ok(refused.stdout.startsWith("action: run this command without"), refused.stdout);
  assert.deepEqual(bodies(), []);
});

void test("file-flock is the default, and only sqlite selects SQLite", async () => {
  assert.equal(receiptBackend({}), fileFlock);
  assert.equal(receiptBackend({ AO_IDEMPOTENCY_BACKEND: "file-flock" }), fileFlock);
  assert.equal(receiptBackend({ AO_IDEMPOTENCY_BACKEND: "sqlite" }), sqliteReceipts);
  for (const name of ["", "SQLite", "file"]) {
    const refused = await call(keyed(friction), { AO_IDEMPOTENCY_BACKEND: name });
    assert.equal(refused.status, 1);
    assert.ok(refused.stdout.startsWith("action: set AO_IDEMPOTENCY_BACKEND to"), refused.stdout);
  }
  assert.equal(existsSync(root), false);
  rpc(false, frame(log()));
  assert.ok(existsSync(receipt()));
});
