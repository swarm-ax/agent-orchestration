import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
  ledger as ledgerPath,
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
    assert.deepEqual(flock, refused);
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

const COLUMNS = "name TEXT PRIMARY KEY, body TEXT NOT NULL, finished INTEGER NOT NULL";
const sql = (text: string) => () => query(root, (db) => db.exec(text));
/** The table this version creates, as SQLite stores its text. */
const OWN_TABLE = `CREATE TABLE receipts (
    name TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    finished INTEGER NOT NULL CHECK (finished IN (0, 1)),
    written_ms INTEGER NOT NULL
  ) STRICT`;
/** A WAL database copied while its writer is open: its main file already says our version, and its
 * last commit is only in the -wal file, which opening it with SQLite would checkpoint. */
const openWal = (table: string) => () => {
  const path = join(home, "other.db");
  query(path, (db) => {
    db.exec(`${table}; PRAGMA user_version=1; PRAGMA journal_mode=WAL; CREATE TABLE late(a)`);
    for (const suffix of ["", "-wal"]) copyFileSync(path + suffix, root + suffix);
  });
  const main = readFileSync(root);
  assert.deepEqual([main[18], main[19], main.readUInt32BE(60)], [2, 2, 1]);
  assert.ok(statSync(`${root}-wal`).size > 0);
  chmodSync(`${root}-wal`, 0o600);
};
const STORES: Record<string, () => unknown> = {
  "a file that is not a database": () => writeFileSync(root, "not a database, only text\n"),
  "a database of another program": sql("CREATE TABLE other(a)"),
  "a newer schema": sql("PRAGMA user_version=2"),
  "a WAL database of another program": sql(
    "PRAGMA journal_mode=WAL; PRAGMA user_version=2; CREATE TABLE other(a)",
  ),
  "a WAL database with commits outside its main file": openWal("CREATE TABLE other(a)"),
  "a WAL database with our table and commits outside its main file": openWal(OWN_TABLE),
  "a WAL database with exactly our table": sql(
    `${OWN_TABLE}; PRAGMA user_version=1; PRAGMA journal_mode=WAL`,
  ),
  "receipts with its columns in another order": sql(
    "PRAGMA user_version=1; CREATE TABLE receipts(body TEXT, name TEXT PRIMARY KEY, finished INTEGER, written_ms INTEGER) STRICT;",
  ),
  "receipts that is not STRICT": sql(
    `PRAGMA user_version=1; CREATE TABLE receipts(${COLUMNS}, written_ms INTEGER NOT NULL)`,
  ),
  "receipts without a primary key": sql(
    "PRAGMA user_version=1; CREATE TABLE receipts(name TEXT, body TEXT, finished INTEGER, written_ms INTEGER) STRICT",
  ),
  "our version without tables": sql("PRAGMA user_version=1"),
  "a dangling link": () => symlinkSync(join(home, "gone"), root),
};
const files = () =>
  ["", "-wal", "-shm", "-journal"].map((suffix) =>
    existsSync(root + suffix) ? readFileSync(root + suffix) : undefined,
  );
async function refusedStore() {
  const before = files();
  for (const k of [key, key, "other"]) {
    const refused = await call(keyed(friction, k));
    assert.equal(refused.status, 1);
    assert.ok(refused.stdout.startsWith(`action: inspect ${root} before`), refused.stdout);
  }
  assert.equal(effects(), 0);
  assert.deepEqual(files(), before);
}
for (const [label, build] of Object.entries(STORES))
  void test(`${label} is refused before the mutation and left as it was`, async () => {
    build();
    // Private, so that only the content can refuse it.
    if (existsSync(root)) chmodSync(root, 0o600);
    await refusedStore();
  });

void test("a store others can read is refused", async () => {
  writeFileSync(root, "");
  chmodSync(root, 0o644);
  await refusedStore();
});

void test("a trigger or index added to the store refuses it", async () => {
  await call(keyed(friction));
  update("CREATE INDEX extra ON receipts(body)");
  const before = files();
  const refused = await call(keyed(friction, "second"));
  assert.ok(refused.stdout.startsWith(`action: inspect ${root} before`), refused.stdout);
  assert.deepEqual(files(), before);
  assert.equal(effects(), 1);
});

const UNWRITABLE: Record<string, { extra?: Record<string, string>; mode?: [string, number] }> = {
  "a read-only store": { mode: [root, 0o400] },
  "a store in a read-only directory": { mode: [state, 0o500] },
  "a full disk": { extra: { TEST_SQLITE_PHASE: "full" } },
};
const refusal = ["log", "--event", "friction"];
for (const [label, { extra, mode }] of Object.entries(UNWRITABLE))
  void test(
    `${label} still replays, and a new key is told to inspect the store`,
    { skip: mode !== undefined && process.getuid?.() === 0 },
    async () => {
      const first = await call(keyed(friction, "first"));
      const [path, bits] = mode ?? [root, 0o600];
      const usual = statSync(path).mode & 0o777;
      const [body] = bodies();
      chmodSync(path, bits);
      try {
        assert.deepEqual(await call(keyed(friction, "first"), extra), first);
        // One command reserves before it writes, and the other only records its refusal.
        for (const args of [friction, refusal]) {
          const refused = await call(keyed(args, "second"), extra);
          assert.equal(refused.status, 1);
          assert.equal(
            refused.stdout,
            `action: inspect ${root} before retrying the mutation: it is not a usable receipt store\n`,
          );
        }
      } finally {
        chmodSync(path, usual);
      }
      assert.equal(effects(), 1);
      assert.deepEqual(bodies(), [body]);
      assert.equal((await call(keyed(friction, "second"))).status, 0);
    },
  );

const INCOHERENT: Record<string, (text: string) => [string, number]> = {
  "a finished flag without a result": (text) => {
    const { fingerprint, ledger } = parse(text);
    return [JSON.stringify({ fingerprint, ledger }), 1];
  },
  "a result without the finished flag": (text) => [text, 0],
};
for (const [label, damage] of Object.entries(INCOHERENT))
  void test(`a row with ${label} survives cleanup and refuses its key`, async () => {
    await call(keyed(friction));
    const [body = ""] = bodies();
    const row = damage(body);
    update("UPDATE receipts SET body = ?, finished = ?, written_ms = 1", ...row);
    assert.equal((await call(keyed(friction, "second"))).status, 0);
    assert.equal(bodies()[0], row[0]);
    const retry = await call(keyed(friction));
    assert.equal(retry.status, 1, retry.stdout);
    assert.ok(retry.stdout.startsWith("action: inspect the interrupted"), retry.stdout);
    assert.equal(effects(), 2);
  });

void test("a published empty file is never initialized", async () => {
  writeFileSync(root, "", { mode: 0o600 });
  await refusedStore();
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
  const linked = friction.map((arg) => (arg === "item-7" ? "https://example.invalid/x" : arg));
  const refused = await call(keyed(linked));
  assert.equal(refused.status, 1);
  assert.ok(refused.stdout.startsWith("action: run this command without"), refused.stdout);
  assert.deepEqual(bodies(), []);
});

void test("a URL note is redacted once and replayed from SQLite", async () => {
  const args = keyed(
    friction.map((arg) => (arg === "one line" ? "https://example.invalid/x" : arg)),
  );
  const first = await call(args);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const saved = host();
  assert.deepEqual(await call(args), first);
  assert.deepEqual(host(), saved);
  assert.equal(effects(), 1);
  assert.ok(read(ledgerPath).includes('"note":"https:x"'));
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

void test("the normal entry point replays a legacy receipt beside foreign sidecars", () => {
  const request = frame(log());
  const first = rpc(false, request);
  const paths = [root + "-journal", root + "-wal", root + "-shm"];
  for (const path of paths) writeFileSync(path, "foreign", { mode: 0o600 });
  const snapshot = () => paths.map((path) => [statSync(path).ino, statSync(path).mode, read(path)]);
  const before = snapshot();
  const inode = statSync(root).ino;
  assert.equal(rpc(false, request), first);
  assert.equal(statSync(root).ino, inode);
  assert.deepEqual(snapshot(), before);
  assert.equal(effects(), 1);
});
