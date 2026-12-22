import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";

import { evaluateLineageGuard, inferLineage, openStateStore } from "./entry.ts";
import { openStateSnapshot } from "./snapshot.ts";

const snapshot = new URL("./snapshot.ts", import.meta.url).href;
const entry = new URL("./entry.ts", import.meta.url).href;
const query =
  "SELECT count(*) AS n, min(fetched_at_ms) AS low, max(fetched_at_ms) AS high FROM etag_cache";

// A child takes one snapshot per request and pauses once, at the requested point of the read,
// until the test has changed the store: before a pass over a file (at its first byte), halfway
// through it, or before the final checks. With `coarse`, every timestamp stays as first seen,
// as on a file system whose clock does not tick during the read.
const reader = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
const { fstatSync: fstat, openSync: open, readSync: read } = fs;
const cell = new Int32Array(new SharedArrayBuffer(4));
let plan, files, passes, paused, firsts;
const pause = () => {
  if (paused) return;
  paused = true;
  fs.writeSync(1, "pause\\n");
  while (!fs.existsSync(plan.go)) Atomics.wait(cell, 0, 0, 1);
  fs.rmSync(plan.go);
};
fs.openSync = (path, ...rest) => {
  const fd = open(path, ...rest);
  if (path === plan?.db) files.set(fd, "main");
  if (path === plan?.db + "-wal") files.set(fd, "wal");
  return fd;
};
fs.readSync = (fd, buffer, offset, length, position) => {
  const file = files?.get(fd);
  if (file === undefined) return read(fd, buffer, offset, length, position);
  if (position === 0) {
    const wal = passes.filter((pass) => pass !== "main").length;
    passes.push(file === "main" ? "main" : ["wal-header", "wal", "wal-header-again"][wal] ?? "wal-more");
  }
  const at = passes.at(-1) === plan.at;
  if (at && (plan.half ? position > 0 : position === 0)) pause();
  const half = at && plan.half && position === 0 ? Math.ceil(length / 2) : length;
  return read(fd, buffer, offset, half, position);
};
fs.fstatSync = (fd, options) => {
  if (plan?.at === "checks" && passes?.length > 0) pause();
  const stat = fstat(fd, options);
  if (!plan?.coarse || !options?.bigint) return stat;
  const key = stat.dev + ":" + stat.ino;
  const first = firsts.get(key) ?? stat;
  firsts.set(key, first);
  const frozen = { mtimeNs: first.mtimeNs, ctimeNs: first.ctimeNs };
  return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, frozen);
};
syncBuiltinESMExports();
const { openStateSnapshot } = await import(${JSON.stringify(snapshot)});
for await (const line of createInterface({ input: process.stdin })) {
  plan = JSON.parse(line);
  [files, passes, paused, firsts] = [new Map(), [], false, new Map()];
  let result;
  try {
    const reader = openStateSnapshot(plan.db);
    try { result = { ...reader.db.prepare(${JSON.stringify(query)}).get() }; }
    finally { reader.close(); }
  } catch { result = "unavailable"; }
  fs.writeSync(1, JSON.stringify({ paused, result }) + "\\n");
}
`;

type Plan = { at: string; half: boolean; coarse: boolean };

function readers(t: TestContext) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", reader], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => ((await lines.next()) as { value: string }).value;
  return async (db: string, plan: Plan, change: () => void) => {
    const go = `${db}.go`;
    child.stdin.write(`${JSON.stringify({ ...plan, db, go })}\n`);
    let line = await next();
    if (line === "pause") {
      change();
      writeFileSync(go, "");
      line = await next();
    }
    return JSON.parse(line) as { paused: boolean; result: unknown };
  };
}

// The store before each row: rows of 1000 bytes in the main file, then six commits that rewrite
// every row in place (so no checkpoint changes the main file's size), only in the WAL.
// `backfilled` checkpoints them into the main file (the WAL stays); `empty` also truncates the WAL
// to 0 bytes, with enough rows that the middle of the main file falls among them.
function seed(dir: string, start: "wal" | "backfilled" | "empty") {
  mkdirSync(dir);
  const path = join(dir, "state.sqlite");
  const store = openStateStore(path, { nowMs: 1 });
  store.db.exec(
    `WITH RECURSIVE a(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM a WHERE x<${start === "empty" ? 400 : 40}) INSERT INTO etag_cache SELECT x,'e',zeroblob(1000),0,NULL,1 FROM a`,
  );
  store.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  for (let i = 1; i <= 6; i += 1) store.db.exec(`UPDATE etag_cache SET fetched_at_ms = ${i}`);
  if (start === "backfilled") store.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  if (start === "empty") store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return { path, store };
}

const commit = (db: { exec: (sql: string) => void }) =>
  db.exec("UPDATE etag_cache SET fetched_at_ms = fetched_at_ms + 100");

void test("a snapshot is unavailable or reads one committed state across every writer change", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "orch-snapshot-race-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const read = readers(t);
  // Each writer change, with the store it starts from.
  type Store = ReturnType<typeof seed>;
  const changes: [string, "wal" | "backfilled" | "empty", (store: Store) => void][] = [
    ["none", "wal", () => {}],
    ["commit", "wal", (s) => commit(s.store.db)],
    ["checkpoint PASSIVE", "wal", (s) => s.store.db.exec("PRAGMA wal_checkpoint(PASSIVE)")],
    ["checkpoint FULL", "wal", (s) => s.store.db.exec("PRAGMA wal_checkpoint(FULL)")],
    ["checkpoint RESTART", "wal", (s) => s.store.db.exec("PRAGMA wal_checkpoint(RESTART)")],
    [
      "WAL reset (RESTART, then a commit rewrites the WAL from its start)",
      "wal",
      (s) => {
        s.store.db.exec("PRAGMA wal_checkpoint(RESTART)");
        commit(s.store.db);
      },
    ],
    ["checkpoint TRUNCATE", "wal", (s) => s.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")],
    [
      "checkpoint TRUNCATE of a backfilled WAL",
      "backfilled",
      (s) => s.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"),
    ],
    ["close (checkpoint, then the WAL is deleted)", "wal", (s) => s.store.close()],
    [
      "main file replaced",
      "wal",
      (s) => {
        const other = join(root, "other.sqlite");
        openStateStore(other, { nowMs: 1 }).close();
        renameSync(other, s.path);
      },
    ],
    [
      "commit and checkpoint TRUNCATE of an empty WAL",
      "empty",
      (s) => {
        commit(s.store.db);
        s.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      },
    ],
  ];
  const points: [string, boolean][] = [
    ["wal-header", false],
    ["wal-header", true],
    ["main", false],
    ["main", true],
    ["wal", false],
    ["wal", true],
    ["wal-header-again", false],
    ["checks", false],
  ];
  const rows: [string, boolean, unknown][] = [];
  const expected: [string, boolean, unknown][] = [];
  let count = 0;
  for (const coarse of [false, true])
    for (const [name, start, change] of changes)
      for (const [at, half] of points) {
        // An empty WAL is never read, so only the main file and the checks have points.
        if (start === "empty" && at !== "main" && at !== "checks") continue;
        count += 1;
        const store = seed(join(root, String(count)), start);
        const before = { ...store.store.db.prepare(query).get() };
        let after: unknown = before;
        const row = `${coarse ? "coarse" : "real"} clock, ${name}, ${half ? "halfway through" : "before"} ${at}`;
        const { paused, result } = await read(store.path, { at, half, coarse }, () => {
          change(store);
          if (name !== "close (checkpoint, then the WAL is deleted)")
            after = { ...store.store.db.prepare(query).get() };
        });
        if (name !== "close (checkpoint, then the WAL is deleted)") store.store.close();
        const same = (state: unknown) => JSON.stringify(result) === JSON.stringify(state);
        const read_ =
          result === "unavailable"
            ? result
            : same(before)
              ? "before"
              : same(after)
                ? "after"
                : "mixed";
        rows.push([row, paused, read_]);
        expected.push([row, true, outcome(name, at, half, coarse)]);
      }
  assert.deepEqual(rows, expected);
});

// What a row must read. A change during the read is seen by a descriptor's size or timestamps,
// the WAL header or an entry, so it is `unavailable`. Only when the timestamps do not tick do
// some changes go unseen, and then the result is still one committed state: a checkpoint only
// copies frames that the WAL still holds and the snapshot replays, and a change after the last
// read leaves what was read. The one exception is the accepted risk: with an empty WAL at both
// checks, a commit and checkpoint inside the main file's read mix its pages.
function outcome(name: string, at: string, half: boolean, coarse: boolean) {
  if (name === "none") return "before";
  if (!coarse) return "unavailable";
  if (["checkpoint PASSIVE", "checkpoint FULL", "checkpoint RESTART"].includes(name))
    return "before";
  // A reset before the first read leaves one whole new generation over a backfilled main file.
  if (name.startsWith("WAL reset") && at === "wal-header" && !half) return "after";
  if (name.startsWith("WAL reset") && at === "checks") return "before";
  if (name === "commit and checkpoint TRUNCATE of an empty WAL") {
    if (at === "checks") return "before";
    return half ? "mixed" : "after";
  }
  return "unavailable";
}

// A writer in another process commits, checkpoints (TRUNCATE, PASSIVE then a WAL reset, RESTART)
// and pauses now and then, as the reviewer's reproduction did; the parent's lineage guard must
// never go back.
const writer = (path: string, commits: number) => `
import { openStateStore, recordPrLineage } from ${JSON.stringify(entry)};
const store = openStateStore(${JSON.stringify(path)}, { nowMs: 1 });
store.db.exec("WITH RECURSIVE a(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM a WHERE x<100) INSERT INTO etag_cache SELECT x,'e',zeroblob(5000),0,NULL,1 FROM a");
console.log("ready");
const cell = new Int32Array(new SharedArrayBuffer(4));
for (let i = 1; i <= ${commits}; i += 1) {
  store.db.exec("UPDATE etag_cache SET fetched_at_ms = " + i);
  recordPrLineage(store, { repo: "owner/repo", prRef: "2", lineageId: "owner/repo#1",
    depth: i % 13 === 0 ? 1 : 0, closedHeadSha: "a".repeat(40), prodFiles: ["a.ts"], prodLoc: 800,
    linkedIssues: [], nowMs: i });
  if (i % 13 === 0) store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  else if (i % 7 === 0) store.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  else if (i % 11 === 0) store.db.exec("PRAGMA wal_checkpoint(RESTART)");
  if (i % 5 === 0) Atomics.wait(cell, 0, 0, 2);
}
store.close();
`;

/** Snapshots under a live writer until it exits: each must hold one commit, never an older one. */
type Counts = { accepted: number; unavailable: number; false: number; guardBack: number };

async function stress(path: string, commits: number): Promise<Counts> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", writer(path, commits)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next();
  let last = [0, 0];
  const counts: Counts = { accepted: 0, unavailable: 0, false: 0, guardBack: 0 };
  let allowed = true;
  while (child.exitCode === null) {
    try {
      const store = openStateSnapshot(path);
      try {
        const { n, low, high } = store.db.prepare(query).get() as {
          n: number;
          low: number;
          high: number;
        };
        const input = { repo: "owner/repo", prRef: "3", prodFiles: ["a.ts"], prodLoc: 800 };
        const lineage = inferLineage(store, { ...input, linkedIssues: [] });
        const updated = lineage.parent?.updatedAtMs ?? 0;
        const parent =
          lineage.parent === undefined ? {} : { parentProdLoc: lineage.parent.prodLoc };
        const allow = evaluateLineageGuard({ depth: lineage.depth, prodLoc: 800, ...parent }).allow;
        const consistent = n === 100 && low === high && (updated === low || updated === low - 1);
        if (!consistent || low < (last[0] ?? 0) || updated < (last[1] ?? 0)) counts.false += 1;
        if (updated < (last[1] ?? 0) && !allowed && allow) counts.guardBack += 1;
        [last, allowed] = [[low, updated], allow];
        counts.accepted += 1;
      } finally {
        store.close();
      }
    } catch {
      counts.unavailable += 1;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(child.exitCode, 0);
  return counts;
}

void test("snapshots under a live writer read only committed states, never an older one", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orch-snapshot-stress-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const counts = await stress(join(dir, "state.sqlite"), 600);
  assert.ok(counts.accepted > 0, JSON.stringify(counts));
  assert.deepEqual(
    { false: counts.false, guardBack: counts.guardBack },
    { false: 0, guardBack: 0 },
    JSON.stringify(counts),
  );
});
