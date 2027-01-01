import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { parseReceipt } from "./idempotency-receipt.ts";
import { ensurePrivateFile } from "./index-store/locks.ts";
import { pythonRegex } from "./parity/regex.ts";
import { sqliteCode } from "./projection/sqlite.ts";
import { readRegularFile } from "./regular-file.ts";

export const SCHEMA_VERSION = 1;
export const RECEIPTS_TABLE = `CREATE TABLE receipts (
    name TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    finished INTEGER NOT NULL CHECK (finished IN (0, 1)),
    written_ms INTEGER NOT NULL
  ) STRICT`;
export const MIGRATING_SUFFIX = ".migrating";
const STAGING = ".sqlite.staging";
const RECEIPT_NAME = pythonRegex(String.raw`^[a-f0-9]{64}\.json\Z`);
const LOCK_NAME = pythonRegex(String.raw`^(?:\.sweep\.lock|lock-[a-f0-9]{3})\Z`);
const SIDECARS: readonly string[] = ["-journal", "-wal", "-shm"];
const { O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_RDONLY, O_RDWR, R_OK, W_OK, X_OK } =
  fs.constants;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** @public */
export type StoreState =
  | "absent"
  | "legacy-empty"
  | "legacy-populated"
  | "legacy-busy"
  | "migrating"
  | "sqlite-ready"
  | "damaged";
/** @public */
export type StoreEvent = "init" | "migrate" | "recover" | "open";
/** @public */
export const STORE_TRANSITIONS = {
  absent: { init: "sqlite-ready", migrate: null, recover: null, open: null },
  "legacy-empty": { init: null, migrate: "sqlite-ready", recover: null, open: null },
  "legacy-populated": { init: null, migrate: "sqlite-ready", recover: null, open: null },
  "legacy-busy": { init: null, migrate: null, recover: null, open: null },
  migrating: { init: null, migrate: null, recover: "sqlite-ready", open: null },
  "sqlite-ready": { init: null, migrate: null, recover: null, open: "sqlite-ready" },
  damaged: { init: null, migrate: null, recover: null, open: null },
} as const satisfies Record<StoreState, Record<StoreEvent, StoreState | null>>;

type Row = { name: string; body: string; finished: 0 | 1; writtenMs: number };
type Found = { state: StoreState; rows?: Row[]; committed?: boolean };
type Outcome = { ok: true } | { ok: false; reason: "busy" | "damaged" | "deferral" };

/** @public */
export function transitionStore(
  state: StoreState,
  event: StoreEvent,
):
  | { ok: true; state: StoreState }
  | { ok: false; error: "illegal-transition"; state: StoreState; event: StoreEvent } {
  const next = STORE_TRANSITIONS[state][event];
  return next
    ? { ok: true, state: next }
    : { ok: false, error: "illegal-transition", state, event };
}

const statOf = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
const hasSidecars = (p: string) => SIDECARS.some((s) => statOf(p + s) !== undefined);
const hasStaging = (p: string) =>
  ["", ...SIDECARS].some((s) => statOf(p + STAGING + s) !== undefined);
const isPlain = (s: fs.Stats | undefined): s is fs.Stats =>
  s !== undefined && !s.isSymbolicLink() && s.isFile();
const isPrivate = (s: fs.Stats | undefined): s is fs.Stats =>
  isPlain(s) && s.nlink === 1 && (s.mode & 0o077) === 0 && s.uid === process.getuid?.();
const allows = (p: string, m: number) => {
  try {
    return (fs.accessSync(p, m), true);
  } catch {
    return false;
  }
};
const fsyncDir = (p: string) => {
  const fd = fs.openSync(p, O_RDONLY | O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};

export function checkSqliteHeader(path: string, allowEmpty: boolean): boolean {
  const j = statOf(path + "-journal");
  const journalOk = j === undefined || (j.isFile() && j.nlink === 0) || isPrivate(j);
  if (!isPrivate(statOf(path)) || statOf(path + "-wal") || statOf(path + "-shm") || !journalOk)
    return false;
  let fd = -1;
  try {
    const buf = Buffer.alloc(100);
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW);
    const n = fs.readSync(fd, buf, 0, 100, 0);
    if (n === 0) return allowEmpty;
    const magic = n >= 100 && buf.toString("latin1", 0, 15) === "SQLite format 3";
    return magic && buf[18] === 1 && buf[19] === 1 && buf.readUInt32BE(60) === SCHEMA_VERSION;
  } catch {
    return false;
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}

export function hasOwnSchema(db: DatabaseSync): boolean {
  const ver = db.prepare("PRAGMA user_version").get()?.user_version;
  const objs = db.prepare("SELECT sql FROM sqlite_schema ORDER BY rowid").all();
  return ver === SCHEMA_VERSION && objs.length === 2 && objs[0]?.sql === RECEIPTS_TABLE;
}

function immutableDb(path: string, check: (db: DatabaseSync) => boolean): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(pathToFileURL(path).href + "?mode=ro&immutable=1", { readOnly: true });
    return hasOwnSchema(db) && check(db);
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

function readOnlyDb(path: string, check: (db: DatabaseSync) => boolean): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout=5000");
    return hasOwnSchema(db) && check(db);
  } catch (error) {
    const code = sqliteCode(error);
    if (code === 5 || code === 6 || statOf(path + "-journal") !== undefined)
      return immutableDb(path, check);
    return false;
  } finally {
    db?.close();
  }
}

const isRecognized = (p: string) => checkSqliteHeader(p, false) && readOnlyDb(p, () => true);
export const isCommonStorePresent = (root: string): boolean =>
  statOf(root + MIGRATING_SUFFIX) !== undefined || isRecognized(root);

function listLegacy(dir: string): string[] | undefined {
  const info = statOf(dir);
  const owned = info !== undefined && !info.isSymbolicLink() && info.isDirectory();
  if (!owned || info.uid !== process.getuid?.() || !allows(dir, R_OK | W_OK | X_OK)) return;
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return;
  }
}

function probeLocks(dir: string, locks: readonly string[]): "free" | "busy" | "damaged" {
  if (locks.length === 0) return "free";
  const bin = allows("/bin/sh", X_OK)
    ? ["/usr/bin/flock", "/bin/flock"].find((p) => allows(p, X_OK))
    : undefined;
  if (bin === undefined) return "damaged";
  for (const name of locks) {
    const full = join(dir, name);
    if (!isPlain(statOf(full))) return "damaged";
    const r = spawnSync(bin, ["-x", "-n", full, "/bin/sh", "-c", ""], {
      stdio: "ignore",
      env: {},
      timeout: 5000,
    });
    if (r.error !== undefined || (r.status !== 0 && r.status !== 1)) return "damaged";
    if (r.status === 1) return "busy";
  }
  return "free";
}

function inspectDir(dir: string): { status: "ok"; rows: Row[] } | { status: "busy" | "damaged" } {
  const names = listLegacy(dir);
  if (names === undefined) return { status: "damaged" };
  const locked = probeLocks(
    dir,
    names.filter((n) => LOCK_NAME.test(n)),
  );
  if (locked !== "free") return { status: locked };
  const rows: Row[] = [];
  for (const name of names) {
    if (LOCK_NAME.test(name)) continue;
    const full = join(dir, name),
      s = statOf(full);
    if (!isPlain(s) || (name !== ".sweep" && (!RECEIPT_NAME.test(name) || s.nlink !== 1)))
      return { status: "damaged" };
    if (name === ".sweep") continue;
    try {
      const body = decoder.decode(readRegularFile(full));
      const finished = parseReceipt(body).result === undefined ? 0 : 1;
      rows.push({ name: name.slice(0, 64), body, finished, writtenMs: Math.floor(s.mtimeMs) });
    } catch {
      return { status: "damaged" };
    }
  }
  return { status: "ok", rows };
}

const dirFail = (s: "busy" | "damaged"): Found => ({
  state: s === "busy" ? "legacy-busy" : "damaged",
});

function classifyMigrating(root: string, migrating: string): Found {
  const dir = inspectDir(migrating);
  if (dir.status !== "ok") return dirFail(dir.status);
  const info = statOf(root);
  if (!info) return { state: hasSidecars(root) ? "damaged" : "migrating", rows: dir.rows };
  if (!isPrivate(info)) return { state: "damaged" };
  if (info.size === 0 && !hasSidecars(root)) return { state: "migrating", rows: dir.rows };
  const match = (db: DatabaseSync) => {
    const sel = db.prepare("SELECT body, finished, written_ms FROM receipts WHERE name = ?");
    return dir.rows.every((r) => {
      const s = sel.get(r.name);
      return s?.body === r.body && s.finished === r.finished && s.written_ms === r.writtenMs;
    });
  };
  return checkSqliteHeader(root, false) && readOnlyDb(root, match)
    ? { state: "migrating", rows: dir.rows, committed: true }
    : { state: "damaged" };
}

/** @public */
export function classifyStore(root: string): Found {
  const migrating = root + MIGRATING_SUFFIX;
  if (statOf(migrating) !== undefined) return classifyMigrating(root, migrating);
  if (hasStaging(root)) return { state: "damaged" };
  const info = statOf(root);
  if (!info) return { state: hasSidecars(root) ? "damaged" : "absent" };
  if (info.isSymbolicLink()) return { state: "damaged" };
  if (info.isDirectory()) {
    if (hasSidecars(root) || !allows(dirname(root), W_OK | X_OK)) return { state: "damaged" };
    const dir = inspectDir(root);
    return dir.status !== "ok"
      ? dirFail(dir.status)
      : { state: dir.rows.length === 0 ? "legacy-empty" : "legacy-populated", rows: dir.rows };
  }
  const ok =
    info.isFile() &&
    (info.size === 0 ? !hasSidecars(root) && checkSqliteHeader(root, true) : isRecognized(root));
  return { state: ok ? "sqlite-ready" : "damaged" };
}

function cleanStaging(staging: string): void {
  for (const s of ["", ...SIDECARS]) {
    const info = statOf(staging + s);
    if (info && !isPrivate(info)) throw new Error("unsafe staging file");
    if (info) fs.unlinkSync(staging + s);
  }
}

function writeStaged(root: string, rows: readonly Row[]): boolean {
  const staging = root + STAGING;
  cleanStaging(staging);
  ensurePrivateFile(staging);
  const db = new DatabaseSync(staging);
  try {
    db.exec(`PRAGMA synchronous=EXTRA; BEGIN IMMEDIATE; ${RECEIPTS_TABLE};`);
    const ins = db.prepare("INSERT INTO receipts VALUES (?, ?, ?, ?)");
    for (const r of rows) ins.run(r.name, r.body, r.finished, r.writtenMs);
    db.exec(`PRAGMA user_version=${SCHEMA_VERSION}; COMMIT;`);
  } finally {
    db.close();
  }
  if (hasSidecars(root)) {
    cleanStaging(staging);
    return false;
  }
  fs.renameSync(staging, root);
  fsyncDir(dirname(root));
  return true;
}

function rollback(root: string, migrating: string): boolean {
  try {
    const info = statOf(root);
    if (isPrivate(info) && info.size === 0) fs.unlinkSync(root);
    fs.renameSync(migrating, root);
    fsyncDir(dirname(root));
    return true;
  } catch {
    return false;
  }
}

function executeTransition(root: string, event: "migrate" | "recover", found: Found): Outcome {
  const migrating = root + MIGRATING_SUFFIX,
    parent = dirname(root);
  if (event === "recover" && found.committed === true) cleanStaging(root + STAGING);
  else {
    if (event === "migrate") fs.renameSync(root, migrating);
    if (!statOf(root)) {
      try {
        fs.closeSync(fs.openSync(root, O_CREAT | O_EXCL | O_NOFOLLOW | O_RDWR, 0o600));
        fsyncDir(parent);
      } catch {
        return { ok: false, reason: "damaged" };
      }
    }
    const recheck = inspectDir(migrating);
    if (recheck.status !== "ok" || hasSidecars(root)) {
      if (event === "migrate" && !rollback(root, migrating))
        return { ok: false, reason: "damaged" };
      return { ok: false, reason: recheck.status === "busy" ? "busy" : "damaged" };
    }
    if (!writeStaged(root, recheck.rows)) {
      if (event === "migrate") rollback(root, migrating);
      return { ok: false, reason: "damaged" };
    }
  }
  fs.rmSync(migrating, { recursive: true, force: true });
  fsyncDir(parent);
  return { ok: true };
}

const EVENTS = {
  absent: "init",
  "sqlite-ready": "open",
  migrating: "recover",
  "legacy-empty": "migrate",
  "legacy-populated": "migrate",
} as const;

export function prepareCommonStore(
  root: string,
  keyName: string,
  admit?: () => boolean,
  dryRun = false,
): Outcome {
  const found = classifyStore(root);
  if (found.state === "legacy-busy" || found.state === "damaged")
    return { ok: false, reason: found.state === "legacy-busy" ? "busy" : "damaged" };
  const event = EVENTS[found.state];
  if (!transitionStore(found.state, event).ok) return { ok: false, reason: "damaged" };
  const fresh = event === "migrate" && !(found.rows ?? []).some((r) => r.name === keyName);
  if (fresh && admit !== undefined && !admit()) return { ok: false, reason: "deferral" };
  return dryRun || event === "init" || event === "open"
    ? { ok: true }
    : executeTransition(root, event, found);
}
