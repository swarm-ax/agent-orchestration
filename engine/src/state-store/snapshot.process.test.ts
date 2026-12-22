import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { openStateStore } from "./entry.ts";

const snapshot = new URL("./snapshot.ts", import.meta.url).href;
const query =
  "SELECT count(*) AS n, coalesce(sum(length(body)), 0) AS bytes, coalesce(sum(fetched_at_ms), 0) AS marks FROM etag_cache";

// Another process takes each snapshot, so its descriptors never share POSIX locks with the writer.
function snapshots(t: TestContext) {
  const script = [
    'import { createInterface } from "node:readline";',
    `const { openStateSnapshot } = await import(${JSON.stringify(snapshot)});`,
    "for await (const path of createInterface({ input: process.stdin })) {",
    "  try {",
    "    const reader = openStateSnapshot(path);",
    `    try { console.log(JSON.stringify(reader.db.prepare(${JSON.stringify(query)}).get())); }`,
    "    finally { reader.close(); }",
    "  } catch (error) { console.log(JSON.stringify({ error: error.message })); }",
    "}",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return async (path: string): Promise<unknown> => {
    child.stdin.write(`${path}\n`);
    const { value } = (await lines.next()) as { value: string };
    return JSON.parse(value);
  };
}

// The WAL rewritten with valid checksums in the given byte order after `edit` changes its last
// frame, as SQLite on such a host would have written it.
function rechain(wal: Buffer, big: boolean, edit = (_out: Buffer, _last: number) => {}): Buffer {
  const out = Buffer.from(wal);
  out.writeUInt32BE(big ? 0x377f0683 : 0x377f0682, 0);
  const size = out.readUInt32BE(8);
  edit(out, out.length - 24 - size);
  const word = (at: number) => (big ? out.readUInt32BE(at) : out.readUInt32LE(at));
  const sum = (at: number, length: number, seed: number[]) => {
    let [a = 0, b = 0] = seed;
    for (let at2 = at; at2 < at + length; at2 += 8) {
      a = (a + word(at2) + b) >>> 0;
      b = (b + word(at2 + 4) + a) >>> 0;
    }
    return [a, b];
  };
  let chain = sum(0, 24, [0, 0]);
  out.writeUInt32BE(chain[0] ?? 0, 24);
  out.writeUInt32BE(chain[1] ?? 0, 28);
  for (let at = 32; at + 24 + size <= out.length; at += 24 + size) {
    chain = sum(at + 24, size, sum(at, 8, chain));
    out.writeUInt32BE(chain[0] ?? 0, at + 16);
    out.writeUInt32BE(chain[1] ?? 0, at + 20);
  }
  return out;
}

void test("a state-store snapshot reads exactly what SQLite commits, through every WAL state", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orch-state-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.sqlite");
  const read = snapshots(t);
  const store = openStateStore(path, { nowMs: 1 });
  const { db } = store;
  const truth = () => ({ ...db.prepare(query).get() });
  const insert = db.prepare("INSERT OR REPLACE INTO etag_cache VALUES (?, 'e', ?, ?, NULL, 1)");
  let seed = 1508;
  const random = (limit: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return Math.floor((seed / 2 ** 31) * limit);
  };
  let checks = 0;
  for (let step = 0; step < 90; step += 1) {
    const op = random(10);
    if (op < 4) insert.run(`k${random(40)}`, "x".repeat(random(300_000)), step);
    else if (op === 4)
      db.prepare("UPDATE etag_cache SET fetched_at_ms = fetched_at_ms + 1 WHERE rowid % 3 = ?").run(
        random(3),
      );
    else if (op === 5) db.prepare("DELETE FROM etag_cache WHERE rowid % 4 = ?").run(random(4));
    else if (op === 6)
      db.exec(`PRAGMA wal_checkpoint(${["PASSIVE", "RESTART", "TRUNCATE"][random(3)]})`);
    else if (op === 7) db.exec("VACUUM");
    else {
      // A large uncommitted transaction spills frames into the WAL; a snapshot must not see them.
      const committed = truth();
      db.exec("PRAGMA cache_size = 2; BEGIN");
      insert.run("spill", "y".repeat(400_000), step);
      assert.deepEqual(await read(path), committed, `step ${step}: open transaction`);
      db.exec("ROLLBACK; PRAGMA cache_size = -2000");
      checks += 1;
    }
    assert.deepEqual(await read(path), truth(), `step ${step}: op ${op}`);
    checks += 1;
  }
  assert.ok(checks >= 90 && statSync(`${path}-wal`).size > 0);
  // The last commit also writes page 1 (user_version), so a copy can change the WAL's page 1.
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const before = truth();
  db.exec("BEGIN; PRAGMA user_version = 7");
  insert.run("last", "z".repeat(10_000), 99);
  db.exec("COMMIT");
  const after = truth();
  const wal = readFileSync(`${path}-wal`);
  const size = wal.readUInt32BE(8);
  assert.equal((wal.length - 32) % (24 + size), 0);
  assert.equal(wal.readUInt32BE(32), 1);
  const pages = wal.readUInt32BE(wal.length - 20 - size);
  const chained = (edit: (out: Buffer, last: number) => void, bytes = wal) =>
    rechain(bytes, false, edit);
  const unavailable = "unavailable";
  // One copy per field that SQLite's WAL recovery checks (walIndexRecover, walDecodeFrame), each
  // with valid checksums unless the row says otherwise. Both readers must give the same result.
  const copies: [string, Buffer, unknown][] = [
    ["torn", wal.subarray(0, wal.length - 100), before],
    ["salted", chained((out, last) => void (out[last + 8] = (out[last + 8] ?? 0) ^ 1)), before],
    [
      "header-salt",
      chained((out) => out.writeUInt32BE((out.readUInt32BE(16) ^ 1) >>> 0, 16)),
      before,
    ],
    ["corrupt", Buffer.from(wal).fill(1, wal.length - 10), before],
    // A header that fails its own checksum makes the whole WAL empty: only the main file counts.
    ["bad-header", Buffer.from(wal).fill(255, 24, 28), before],
    ["magic", chained((out) => out.writeUInt32BE(0x377f0684, 0)), before],
    ["big-endian", rechain(wal, true), after],
    // SQLite refuses another format version once the header checksum holds, and reads no header
    // field of a WAL with no frame.
    ["version", chained((out) => out.writeUInt32BE(3007001, 4)), unavailable],
    ["version-unchecked", Buffer.from(wal).fill(1, 4, 8), before],
    [
      "version-no-frame",
      chained((out) => out.writeUInt32BE(3007001, 4), wal.subarray(0, 32)),
      before,
    ],
    ["checkpoint-sequence", chained((out) => out.writeUInt32BE(9, 12)), after],
    ...[256, 1000, 8192, 131_072].map((page): [string, Buffer, unknown] => [
      `page-size-${page}`,
      chained((out) => out.writeUInt32BE(page, 8)),
      before,
    ]),
    ["page-zero-commit", chained((out, last) => out.writeUInt32BE(0, last)), before],
    ["page-zero-first", chained((out) => out.writeUInt32BE(0, 32)), before],
    ["uncommitted", chained((out, last) => out.writeUInt32BE(0, last + 4)), before],
    ["grown", chained((out, last) => out.writeUInt32BE(pages + 1, last + 4)), after],
    ["huge", chained((out, last) => out.writeUInt32BE(0x7fffffff, last + 4)), after],
    ["shrunk", chained((out, last) => out.writeUInt32BE(1, last + 4)), unavailable],
    // Page 1 read from the WAL: SQLite refuses a read format above 2.
    ["read-format", chained((out) => void (out[32 + 24 + 19] = 3)), unavailable],
  ];
  const both = async (name: string, bytes: Buffer, shm?: Buffer) => {
    mkdirSync(join(dir, name));
    copyFileSync(path, join(dir, name, "state.sqlite"));
    writeFileSync(join(dir, name, "state.sqlite-wal"), bytes);
    if (shm !== undefined) writeFileSync(join(dir, name, "state.sqlite-shm"), shm);
    const ours = (await read(join(dir, name, "state.sqlite"))) as object;
    // SQLite's own reader is the oracle (it may write a -shm here: this copy is the test's).
    let sqlite: unknown;
    try {
      const reader = new DatabaseSync(join(dir, name, "state.sqlite"), { readOnly: true });
      try {
        sqlite = { ...reader.prepare(query).get() };
      } finally {
        reader.close();
      }
    } catch {
      sqlite = unavailable;
    }
    return [name, "error" in ours ? unavailable : ours, sqlite];
  };
  const results = [];
  for (const [name, bytes] of copies) results.push(await both(name, bytes));
  assert.deepEqual(
    results,
    copies.map(([name, , expected]) => [name, expected, expected]),
  );
  // The -shm is never read: neither a live one whose nBackfill says the main file holds the WAL,
  // nor garbage that makes SQLite recover the WAL.
  db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  const live = readFileSync(`${path}-wal`);
  for (const [name, shm] of [
    ["backfilled", readFileSync(`${path}-shm`)],
    ["garbage-shm", Buffer.alloc(32_768, 0xaa)],
  ] as const)
    assert.deepEqual(await both(name, live, shm), [name, after, after]);
  store.close();
  assert.deepEqual(await read(path), after);
});
