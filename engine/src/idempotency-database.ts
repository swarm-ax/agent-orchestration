import fs from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { ensurePrivateFile, type Deadline } from "./index-store/locks.ts";

const AOID = 0x414f4944;
const SCHEMA_VERSION = 1;
const TABLE = `CREATE TABLE receipts (
    name TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    finished INTEGER NOT NULL CHECK (finished IN (0, 1)),
    written_ms INTEGER NOT NULL
  ) STRICT`;
const FOREIGN = "not a receipt store of this version";

const stat = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false });

export function requirePrivate(info: fs.Stats): void {
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  )
    throw new Error(FOREIGN);
}

export function checkSidecars(path: string, existing: boolean): void {
  if (stat(path + "-wal") || stat(path + "-shm")) throw new Error(FOREIGN);
  const journal = stat(path + "-journal");
  if (journal) {
    if (!existing) throw new Error(FOREIGN);
    requirePrivate(journal);
    // SQLite can leave an empty file or a zeroed magic before syncing the journal.
    // A different signature is not ours to discard, even beside a marked database.
    const fd = fs.openSync(path + "-journal", fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const magic = Buffer.alloc(8);
      const size = fs.readSync(fd, magic, 0, 8, 0);
      if (
        size !== 0 &&
        (size !== 8 || !["0000000000000000", "d9d505f920a163d7"].includes(magic.toString("hex")))
      )
        throw new Error(FOREIGN);
    } finally {
      fs.closeSync(fd);
    }
  }
}

// Page one may already describe pages that only rollback can restore. Check ownership and
// rollback format without asking SQLite to interpret the incomplete database.
function checkHeader(path: string): void {
  const header = Buffer.alloc(100);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    requirePrivate(fs.fstatSync(fd));
    if (
      fs.readSync(fd, header, 0, 100, 0) !== 100 ||
      header.toString("latin1", 0, 16) !== "SQLite format 3\0" ||
      header[18] !== 1 ||
      header[19] !== 1 ||
      header.readUInt32BE(60) !== SCHEMA_VERSION ||
      header.readUInt32BE(68) !== AOID
    )
      throw new Error(FOREIGN);
  } finally {
    fs.closeSync(fd);
  }
}

function validate(db: DatabaseSync): void {
  const mark = db.prepare("PRAGMA application_id").get()?.application_id;
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  const objects = db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY rowid")
    .all();
  const [table, index] = objects;
  if (
    mark !== AOID ||
    version !== SCHEMA_VERSION ||
    objects.length !== 2 ||
    table?.type !== "table" ||
    table.name !== "receipts" ||
    table.tbl_name !== "receipts" ||
    table.sql !== TABLE ||
    index?.type !== "index" ||
    index.name !== "sqlite_autoindex_receipts_1" ||
    index.tbl_name !== "receipts" ||
    index.sql !== null
  )
    throw new Error(FOREIGN);
}

export function sync(path: string): void {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function initialize(path: string): void {
  ensurePrivateFile(path);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA synchronous=EXTRA; PRAGMA journal_mode=DELETE");
    db.exec(
      `BEGIN IMMEDIATE; ${TABLE}; PRAGMA application_id=${AOID}; PRAGMA user_version=${SCHEMA_VERSION}; COMMIT`,
    );
    validate(db);
  } finally {
    db.close();
  }
  checkSidecars(path, false);
  sync(path);
}

function publish(root: string): void {
  // Only this invocation owns this directory. Never reuse or sweep a name left by a crash.
  const dir = fs.mkdtempSync(root + ".staging-");
  const path = join(dir, "store");
  try {
    initialize(path);
    sync(dir);
    checkSidecars(root, false);
    if (stat(root)) throw new Error(FOREIGN);
    // SQLite writers hold the common lock. A racing legacy mkdir also blocks this rename.
    fs.renameSync(path, root);
    sync(dirname(root));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

export function setReceiptWait(db: DatabaseSync, limit: Deadline, finished: boolean): void {
  // Admission bounds the reservation. Once the effect ran, give readers at least the
  // original five seconds to leave before giving up on recording its result.
  const wait = Math.max(finished ? 5000 : 0, Math.floor(limit.end - performance.now()));
  db.exec(`PRAGMA busy_timeout=${wait}`);
}

/** Called only while holding the common receipt lock, including during rollback. */
export function openReceipts(root: string, limit: Deadline): DatabaseSync {
  const info = stat(root);
  checkSidecars(root, info !== undefined);
  if (info) requirePrivate(info);
  else publish(root);
  checkHeader(root);
  const db = new DatabaseSync(pathToFileURL(root).href + "?mode=rw");
  try {
    setReceiptWait(db, limit, false);
    db.exec("PRAGMA synchronous=EXTRA");
    validate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
