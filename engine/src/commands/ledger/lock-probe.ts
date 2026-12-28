// Whether Python could take the writers' lock of a ledger, decided without opening the lock in this
// process: closing any descriptor of it here would drop the POSIX locks of a writer in this process.
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  statSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";

import { spawnTextExec } from "../../core/entry.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import { holdingLockDb } from "../shared/lock-db.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { unlinkIfSame } from "./store.ts";

const PROBE_MS = 5_000;
/**
 * `_open_lock_db` without its writes. The header must not name WAL mode: Python would rewrite it and
 * opening it creates files. `mode=rw` never creates the lock, and a transaction that changes no page
 * leaves its bytes and times alone. A held lock ends in `database is locked`, so nothing is printed.
 */
const PROBE = `
const { closeSync, openSync, readSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { pathToFileURL } = require("node:url");
const path = process.argv[1];
const header = Buffer.alloc(20);
const fd = openSync(path, "r");
readSync(fd, header, 0, 20, 0);
closeSync(fd);
if (header[18] !== 1 || header[19] !== 1) process.exit(1);
const url = pathToFileURL(path);
url.search = "?mode=rw";
const db = new DatabaseSync(url, { timeout: 0 });
db.exec("BEGIN IMMEDIATE");
const ask = (sql) => JSON.stringify(db.prepare(sql).all().map((row) => Object.values(row)));
const intact = ask("PRAGMA user_version") === "[[1]]" && ask("SELECT id FROM guard") === "[[1]]" &&
  ask("PRAGMA integrity_check") === '[["ok"]]';
db.exec("ROLLBACK");
db.close();
if (intact) console.log("intact");
`;

/** Defers unless the lock at `path` is the plain private file, without sidecars, Python accepts. */
/**
 * Creates an absent lock file atomically (`wx`), initializes it under `holdingLockDb`, and checks
 * `real` stays below `rotateAt`. If rotation becomes due or locking fails, removes the file only
 * when its `(dev, ino)` still matches the file this call created.
 */
export function ensureLockBeforeRotate(real: string, lockPath: string, rotateAt: number): void {
  if ((lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= rotateAt)
    deferNow("ledger needs rotation");
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") deferNow("ledger lock appeared");
    throw error;
  }
  const created = fstatSync(fd, { bigint: true });
  closeSync(fd);
  let needsRotate: boolean;
  try {
    needsRotate = holdingLockDb(
      lockPath,
      () => (lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= rotateAt,
    );
  } catch (error) {
    unlinkIfSame(lockPath, created.dev, created.ino);
    throw error;
  }
  if (needsRotate) {
    unlinkIfSame(lockPath, created.dev, created.ino);
    deferNow("ledger needs rotation");
  }
  markWrite(lockPath);
}

export function requirePlainLock(path: string): void {
  const info = lstatSync(path);
  if (
    !info.isFile() ||
    (info.mode & 0o677) !== 0o600 ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    ["-journal", "-wal", "-shm"].some((suffix) => !isAbsent(path + suffix))
  )
    deferNow("ledger lock needs Python");
}

const inode = (info: Stats): string => `${info.dev}:${info.ino}`;

/**
 * A check to run on a file before this process opens it: one that is, under any name, a lock or index
 * database beside the ledger defers unopened.
 */
export function databaseGuard(folder: string): (file: string) => void {
  const databases = new Set(
    readdirSync(folder)
      .filter((name) => name.includes(".sqlite"))
      .flatMap((name) => {
        const info = statSync(join(folder, name), { throwIfNoEntry: false });
        return info === undefined ? [] : [inode(info)];
      }),
  );
  return (file) => {
    const info = statSync(file, { throwIfNoEntry: false });
    if (info !== undefined && databases.has(inode(info))) deferNow("file is a ledger database");
  };
}

/**
 * Defers unless the lock at `path` is intact and free right now. A child Node checks both. The native
 * binary cannot run one: its `execPath` is itself, and unlike in Node its `argv[0]` is another name.
 */
export function requireFreeLock(path: string): void {
  if (process.argv[0] !== process.execPath) deferNow("no Node to inspect the ledger lock");
  const probe = spawnTextExec({
    file: process.execPath,
    args: ["-e", PROBE, path],
    cwd: "/",
    env: {},
    input: new Uint8Array(),
    timeoutMs: PROBE_MS,
  });
  if (
    probe.kind !== "exit" ||
    probe.status !== 0 ||
    new TextDecoder().decode(probe.stdout) !== "intact\n"
  )
    deferNow("ledger lock is damaged or busy");
}
