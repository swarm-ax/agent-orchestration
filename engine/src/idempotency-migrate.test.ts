import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import {
  classifyStore,
  RECEIPTS_TABLE,
  STORE_TRANSITIONS,
  transitionStore,
  type StoreEvent,
  type StoreState,
} from "./idempotency-migrate.ts";

const sandbox = mkdtempSync("/var/tmp/ao-idemp-mig-unit-");
chmodSync(sandbox, 0o700);
after(() => rmSync(sandbox, { recursive: true, force: true }));

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const FINISHED_BODY = JSON.stringify({
  fingerprint: "fp-a",
  result: { status: 0, stdout: "ok\n", stderr: "" },
});
const PENDING_BODY = JSON.stringify({ fingerprint: "fp-b" });

let seq = 0;
function freshRoot(): string {
  seq += 1;
  const dir = join(sandbox, `case-${seq}`);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  return join(dir, ".idempotency");
}

function writeSqliteStore(path: string, rows: readonly [string, string, number, number][]): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(`BEGIN IMMEDIATE; ${RECEIPTS_TABLE}; PRAGMA user_version=1; COMMIT;`);
    const insert = db.prepare(
      "INSERT INTO receipts (name, body, finished, written_ms) VALUES (?, ?, ?, ?)",
    );
    for (const row of rows) insert.run(...row);
  } finally {
    db.close();
  }
  chmodSync(path, 0o600);
}

const MATRIX: readonly [StoreState, StoreEvent, StoreState | null][] = [
  ["absent", "init", "sqlite-ready"],
  ["absent", "migrate", null],
  ["absent", "recover", null],
  ["absent", "open", null],
  ["legacy-empty", "init", null],
  ["legacy-empty", "migrate", "sqlite-ready"],
  ["legacy-empty", "recover", null],
  ["legacy-empty", "open", null],
  ["legacy-populated", "init", null],
  ["legacy-populated", "migrate", "sqlite-ready"],
  ["legacy-populated", "recover", null],
  ["legacy-populated", "open", null],
  ["legacy-busy", "init", null],
  ["legacy-busy", "migrate", null],
  ["legacy-busy", "recover", null],
  ["legacy-busy", "open", null],
  ["migrating", "init", null],
  ["migrating", "migrate", null],
  ["migrating", "recover", "sqlite-ready"],
  ["migrating", "open", null],
  ["sqlite-ready", "init", null],
  ["sqlite-ready", "migrate", null],
  ["sqlite-ready", "recover", null],
  ["sqlite-ready", "open", "sqlite-ready"],
  ["damaged", "init", null],
  ["damaged", "migrate", null],
  ["damaged", "recover", null],
  ["damaged", "open", null],
];

void test("store lifecycle transition table covers the full state x event matrix", () => {
  const states = Object.keys(STORE_TRANSITIONS) as StoreState[];
  assert.equal(MATRIX.length, states.length * 4);
  for (const [state, event, expected] of MATRIX) {
    assert.equal(STORE_TRANSITIONS[state][event], expected);
    const result = transitionStore(state, event);
    if (expected === null) {
      assert.deepEqual(result, { ok: false, error: "illegal-transition", state, event });
    } else {
      assert.deepEqual(result, { ok: true, state: expected });
    }
  }
});

void test("classifyStore distinguishes absent, empty, populated, migrating and sqlite-ready", () => {
  const absent = freshRoot();
  assert.equal(classifyStore(absent).state, "absent");

  const emptyDir = freshRoot();
  mkdirSync(emptyDir, { mode: 0o700 });
  assert.equal(classifyStore(emptyDir).state, "legacy-empty");

  const sweepOnly = freshRoot();
  mkdirSync(sweepOnly, { mode: 0o700 });
  writeFileSync(join(sweepOnly, ".sweep"), "", { mode: 0o600 });
  assert.equal(classifyStore(sweepOnly).state, "legacy-empty");

  const populated = freshRoot();
  mkdirSync(populated, { mode: 0o700 });
  writeFileSync(join(populated, `${HASH_A}.json`), FINISHED_BODY, { mode: 0o600 });
  writeFileSync(join(populated, `${HASH_B}.json`), PENDING_BODY, { mode: 0o600 });
  const pop = classifyStore(populated);
  assert.equal(pop.state, "legacy-populated");
  assert.equal(pop.rows?.length, 2);

  const zeroFile = freshRoot();
  writeFileSync(zeroFile, "", { mode: 0o600 });
  assert.equal(classifyStore(zeroFile).state, "sqlite-ready");

  const readyDb = freshRoot();
  writeSqliteStore(readyDb, [[HASH_A, FINISHED_BODY, 1, 1000]]);
  assert.equal(classifyStore(readyDb).state, "sqlite-ready");

  const c1 = freshRoot();
  mkdirSync(`${c1}.migrating`, { mode: 0o700 });
  writeFileSync(join(`${c1}.migrating`, `${HASH_A}.json`), FINISHED_BODY, { mode: 0o600 });
  assert.equal(classifyStore(c1).state, "migrating");

  const c2 = freshRoot();
  mkdirSync(`${c2}.migrating`, { mode: 0o700 });
  writeFileSync(c2, "", { mode: 0o600 });
  assert.equal(classifyStore(c2).state, "migrating");

  const c4 = freshRoot();
  mkdirSync(`${c4}.migrating`, { mode: 0o700 });
  const file = join(`${c4}.migrating`, `${HASH_A}.json`);
  writeFileSync(file, FINISHED_BODY, { mode: 0o600 });
  const inspected = classifyStore(c4);
  assert.equal(inspected.state, "migrating");
  const writtenMs = inspected.rows?.[0]?.writtenMs ?? 0;
  writeSqliteStore(c4, [[HASH_A, FINISHED_BODY, 1, writtenMs]]);
  assert.equal(classifyStore(c4).state, "migrating");
});

void test("classifyStore stops on damaged, unrecognised, symlinked and ambiguous states", () => {
  const foreign = freshRoot();
  writeFileSync(foreign, "not sqlite", { mode: 0o600 });
  assert.equal(classifyStore(foreign).state, "damaged");

  const walDb = freshRoot();
  const db = new DatabaseSync(walDb);
  db.exec(`PRAGMA journal_mode=WAL; ${RECEIPTS_TABLE}; PRAGMA user_version=1;`);
  db.close();
  chmodSync(walDb, 0o600);
  assert.equal(classifyStore(walDb).state, "damaged");

  const badMode = freshRoot();
  writeFileSync(badMode, "", { mode: 0o644 });
  assert.equal(classifyStore(badMode).state, "damaged");

  const linkedRoot = freshRoot();
  const target = `${linkedRoot}.target`;
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, linkedRoot);
  assert.equal(classifyStore(linkedRoot).state, "damaged");

  const linkedEntry = freshRoot();
  mkdirSync(linkedEntry, { mode: 0o700 });
  const outside = join(sandbox, "outside.json");
  writeFileSync(outside, FINISHED_BODY, { mode: 0o600 });
  symlinkSync(outside, join(linkedEntry, `${HASH_A}.json`));
  assert.equal(classifyStore(linkedEntry).state, "damaged");

  const corruptJson = freshRoot();
  mkdirSync(corruptJson, { mode: 0o700 });
  writeFileSync(join(corruptJson, `${HASH_A}.json`), "{", { mode: 0o600 });
  assert.equal(classifyStore(corruptJson).state, "damaged");

  const pyOnly = freshRoot();
  mkdirSync(pyOnly, { mode: 0o700 });
  writeFileSync(
    join(pyOnly, `${HASH_A}.json`),
    '{"fingerprint":"f","result":{"status":9007199254740993,"stdout":"","stderr":""}}',
    { mode: 0o600 },
  );
  assert.equal(classifyStore(pyOnly).state, "damaged");

  const strayTemp = freshRoot();
  mkdirSync(strayTemp, { mode: 0o700 });
  writeFileSync(join(strayTemp, ".orch-leftover"), "x", { mode: 0o600 });
  assert.equal(classifyStore(strayTemp).state, "damaged");

  const subDir = freshRoot();
  mkdirSync(join(subDir, "nested"), { mode: 0o700, recursive: true });
  assert.equal(classifyStore(subDir).state, "damaged");

  const twoDirs = freshRoot();
  mkdirSync(twoDirs, { mode: 0o700 });
  mkdirSync(`${twoDirs}.migrating`, { mode: 0o700 });
  assert.equal(classifyStore(twoDirs).state, "damaged");

  const strayStaging = freshRoot();
  writeSqliteStore(strayStaging, []);
  writeFileSync(`${strayStaging}.sqlite.staging`, "", { mode: 0o600 });
  assert.equal(classifyStore(strayStaging).state, "damaged");

  const c4Mismatch = freshRoot();
  mkdirSync(`${c4Mismatch}.migrating`, { mode: 0o700 });
  writeFileSync(join(`${c4Mismatch}.migrating`, `${HASH_A}.json`), FINISHED_BODY, { mode: 0o600 });
  writeSqliteStore(c4Mismatch, []);
  assert.equal(classifyStore(c4Mismatch).state, "damaged");

  const readOnlyDir = freshRoot();
  mkdirSync(readOnlyDir, { mode: 0o700 });
  chmodSync(readOnlyDir, 0o500);
  try {
    if (process.getuid?.() !== 0) assert.equal(classifyStore(readOnlyDir).state, "damaged");
  } finally {
    chmodSync(readOnlyDir, 0o700);
  }
});

void test("classifyStore stops on F1 dir sidecars, F3 foreign v1+journal, and F4 staging sidecar", () => {
  const dirWithJournal = freshRoot();
  mkdirSync(dirWithJournal, { mode: 0o700 });
  writeFileSync(`${dirWithJournal}-journal`, "hot", { mode: 0o600 });
  assert.equal(classifyStore(dirWithJournal).state, "damaged");

  const dirWithWal = freshRoot();
  mkdirSync(dirWithWal, { mode: 0o700 });
  writeFileSync(`${dirWithWal}-wal`, "stale-wal", { mode: 0o600 });
  assert.equal(classifyStore(dirWithWal).state, "damaged");

  const foreignGarbage = freshRoot();
  const fdb = new DatabaseSync(foreignGarbage);
  fdb.exec("CREATE TABLE other(a); PRAGMA user_version=1;");
  fdb.close();
  chmodSync(foreignGarbage, 0o600);
  writeFileSync(`${foreignGarbage}-journal`, "garbage-journal", { mode: 0o600 });
  assert.equal(classifyStore(foreignGarbage).state, "damaged");

  const foreignHot = freshRoot();
  const src = `${foreignHot}.src`;
  const hotDb = new DatabaseSync(src);
  try {
    hotDb.exec(
      "CREATE TABLE other(a); PRAGMA user_version=1; BEGIN IMMEDIATE; INSERT INTO other VALUES (1);",
    );
    copyFileSync(src, foreignHot);
    copyFileSync(`${src}-journal`, `${foreignHot}-journal`);
  } finally {
    hotDb.close();
  }
  chmodSync(foreignHot, 0o600);
  chmodSync(`${foreignHot}-journal`, 0o600);
  assert.equal(classifyStore(foreignHot).state, "damaged");

  const dirWithStagingWal = freshRoot();
  mkdirSync(dirWithStagingWal, { mode: 0o700 });
  writeFileSync(`${dirWithStagingWal}.sqlite.staging-wal`, "stray-wal", { mode: 0o600 });
  assert.equal(classifyStore(dirWithStagingWal).state, "damaged");
});
