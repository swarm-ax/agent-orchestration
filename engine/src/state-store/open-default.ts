// Safe lazy-on-write opener and hardened reader for lineage.db (#617 S1a): POSIX 0600 files,
// owner non-world-writable parent dirs, WAL-free steady-state fast path, 750ms CLI busy timeout.
import * as fs from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { openExistingStore } from "./existing-store.ts";
import { guardedPath } from "./handle-guard.ts";
import { isPrivateExistingDir } from "./path.ts";
import { STATE_STORE_SCHEMA_VERSION } from "./schema.ts";
import { SnapshotChanged, stamp, readSnapshotImage, scanCommittedWalPages } from "./snapshot.ts";
import * as st from "./store.ts";

export const DEFAULT_LINEAGE_BUSY_TIMEOUT_MS = 750;
const BACKOFF = [25, 50, 100] as const;
const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
const { O_CREAT, O_EXCL, O_NOFOLLOW, O_RDWR } = fs.constants;
export const LINEAGE_ACTIONS = {
  checkpoint:
    "checkpoint lineage.db with the matching engine/SQLite version (PRAGMA wal_checkpoint(TRUNCATE)), or move lineage.db, lineage.db-wal and lineage.db-shm aside so the next write recreates a clean v4 store",
  unreadable:
    "inspect or move lineage.db, lineage.db-wal and lineage.db-shm aside so the next write recreates a clean v4 store",
  outdated: "let the next review-round or land-check writer migrate the store to v4",
  unsupported: "upgrade the agent-orchestration skill/engine to match the store schema",
  locked: "retry after concurrent writers finish; the current round/merge stands",
  unsafeDir:
    "place --ledger inside a private 0700 directory or set AO_DAEMON_STATE_STORE to a private path",
} as const;
export type LineageOpenError = {
  readonly kind: "error";
  readonly reason:
    | "state-store-unavailable"
    | "state-store-outdated"
    | "state-store-unsupported"
    | "state-store-locked"
    | "unsafe-dir";
  readonly cause: string;
  readonly action: string;
};
export type SafeReaderResult =
  | { readonly kind: "ok"; readonly store: st.StateReader }
  | { readonly kind: "missing" }
  | LineageOpenError;
export type SafeWriterResult =
  | { readonly kind: "ok"; readonly store: st.StateStore }
  | LineageOpenError;
export type OpenLineageOptions = { readonly busyTimeoutMs?: number; readonly nowMs?: number };
type R = LineageOpenError["reason"];
const A = LINEAGE_ACTIONS;
const mk = (reason: R, cause: string, k: keyof typeof A) =>
  ({ kind: "error", reason, cause, action: A[k] }) as const;
const S = "the state store ";
const E_BAD = mk("state-store-unavailable", `${S}cannot be opened`, "unreadable");
const E_OUT = mk("state-store-outdated", `${S}predates the v4 lineage tables`, "outdated");
const E_FUT = mk("state-store-unsupported", `${S}has a newer or unknown schema`, "unsupported");
const E_LOCK = mk("state-store-locked", `${S}is locked`, "locked");
const E_DIR = mk("unsafe-dir", "derived state store directory is not private", "unsafeDir");
const isLegacy = (v: number) => v === 1 || v === 2 || v === 3;
const safe = <T, F = T>(fn: () => T, fb: F): T | F => {
  try {
    return fn();
  } catch {
    return fb;
  }
};
const isBusy = (e: unknown) => safe(() => st.sqliteCode(e) === 5 || st.sqliteCode(e) === 6, false);
const statP = (p: string, l: boolean) =>
  safe(
    () => (l ? fs.lstatSync : fs.statSync)(p, { bigint: true, throwIfNoEntry: false }) ?? null,
    false as const,
  );
const owned = (s: fs.BigIntStats, uid = process.getuid?.()) =>
  s.isFile() && s.nlink === 1n && (uid === undefined || s.uid === BigInt(uid));
function entryOk(s: fs.BigIntStats, rw: "r" | "w"): boolean {
  if (!owned(s)) return false;
  if (process.getuid === undefined) return true;
  const p = Number(s.mode & 0o7777n);
  return rw === "w" ? p === 0o600 : p === 0o400 || p === 0o600;
}
function checkStore(path: string, rw: "r" | "w"): "missing" | "ok" | "unsafe" {
  for (const s of ["-wal", "-shm", "-journal", ""]) {
    const b = statP(`${path}${s}`, true);
    if (b === false) return "unsafe";
    if (b === null) {
      if (s === "") return "missing";
      continue;
    }
    if (!entryOk(b, rw)) return "unsafe";
  }
  return "ok";
}
function lineagePath(raw: string): string | undefined {
  try {
    return guardedPath(raw);
  } catch (error) {
    if (["ENOTDIR", "EACCES", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return undefined;
    throw error;
  }
}
/** Pre-validates a derived store and sidecars before review-pack takes an in-memory snapshot. */
export function validateSnapshotFiles(raw: string): "missing" | "ok" | "unsafe" {
  const path = lineagePath(raw);
  if (path === undefined) return "unsafe";
  const s = statP(path, true);
  if (s === null) return "missing";
  return s !== false && isPrivateExistingDir(dirname(path)) ? checkStore(path, "r") : "unsafe";
}
function ensureDir(dir: string): boolean {
  const todo: string[] = [];
  for (let c = dir; ; c = dirname(c)) {
    const ck = statP(c, false);
    if (ck === false || (ck === null && dirname(c) === c)) return false;
    if (ck !== null) break;
    todo.push(c);
  }
  for (const m of todo.reverse()) {
    const made = safe(() => (fs.mkdirSync(m, m === dir ? 0o700 : 0o777), true), false);
    if (!made && (statP(m, false) === null || statP(m, false) === false)) return false;
  }
  return isPrivateExistingDir(dir);
}
/** Maps a state-store open error into its fixed cause and action (never leaks raw error text). */
export function classifyLineageOpenError(e: unknown): LineageOpenError {
  if (isBusy(e)) return E_LOCK;
  return safe(() => {
    if (!(e instanceof st.SchemaVersionError)) return E_BAD;
    if (isLegacy(e.found)) return E_OUT;
    return Number.isFinite(e.found) && e.found > e.expected ? E_FUT : E_BAD;
  }, E_BAD);
}
type Probe =
  | "large-wal-schema-change"
  | "retry"
  | "v4-wal"
  | "v4-non-wal"
  | "legacy"
  | "empty-wal"
  | "future"
  | "foreign"
  | "busy";
function inspect(db: DatabaseSync, wal: boolean): Probe {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='meta' COLLATE NOCASE").get()) {
    return wal &&
      db.prepare("SELECT count(*) AS n FROM sqlite_master").get()?.n === 0 &&
      ["user_version", "application_id", "schema_version"].every(
        (k) => db.prepare("PRAGMA " + k).get()?.[k] === 0,
      )
      ? "empty-wal"
      : "foreign";
  }
  const version = st.readSchemaVersion(db);
  if (version === STATE_STORE_SCHEMA_VERSION) return wal ? "v4-wal" : "v4-non-wal";
  if (isLegacy(version)) return "legacy";
  return version > STATE_STORE_SCHEMA_VERSION ? "future" : "foreign";
}
function header(path: string, main: fs.BigIntStats): boolean | undefined {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const b = new Uint8Array(100);
    if (
      stamp(fs.fstatSync(fd, { bigint: true })) !== stamp(main) ||
      fs.readSync(fd, b, 0, 100, 0) !== 100 ||
      String.fromCharCode(...b.subarray(0, 16)) !== "SQLite format 3\0" ||
      b[18] !== b[19] ||
      (b[19] !== 1 && b[19] !== 2)
    )
      return undefined;
    const size = new DataView(b.buffer).getUint16(16);
    if (size !== 1 && (size < 512 || !Number.isInteger(Math.log2(size)))) return undefined;
    return b[18] === 2 && b[19] === 2;
  } finally {
    fs.closeSync(fd);
  }
}
function immutable(path: string): DatabaseSync {
  const url = pathToFileURL(path);
  url.searchParams.set("immutable", "1");
  return new DatabaseSync(url, { readOnly: true });
}
function protectedPages(path: string): Set<number> | "foreign" | "future" {
  using db = immutable(path);
  const version = inspect(db, true);
  if (version === "future") return version;
  if (version !== "v4-wal") return "foreign";
  const pages = new Set([1]);
  for (const row of db
    .prepare("SELECT DISTINCT pageno FROM dbstat WHERE name IN ('sqlite_schema','meta')")
    .iterate())
    pages.add(Number(row.pageno));
  return pages;
}
function probeOnce(
  path: string,
  main: fs.BigIntStats,
  log: bigint,
  journal: bigint,
  deadline: number,
): Probe {
  const wal = header(path, main);
  if (wal === undefined) return "foreign";
  if (log >= 32n) {
    if (!wal) return "foreign";
    if (main.size + log > 134217728n)
      return scanCommittedWalPages(path, () => protectedPages(path));
    const image = readSnapshotImage(path);
    using db = new DatabaseSync(":memory:");
    db.deserialize(image);
    return inspect(db, wal);
  }
  // BEGIN EXCLUSIVE can lock a DELETE database before the first journal write.
  if (!wal || journal > 0n) {
    if (wal) return "foreign";
    using db = new DatabaseSync(path, { readOnly: true });
    db.exec(`PRAGMA busy_timeout=${Math.max(0, deadline - Date.now())}`);
    return inspect(db, false);
  }
  using db = immutable(path);
  return inspect(db, wal);
}
function probeExistingFile(path: string, rw: "r" | "w", deadline: number): Probe {
  const files = () =>
    ["", "-wal", "-journal"].map((s) =>
      fs.lstatSync(path + s, { bigint: true, throwIfNoEntry: false }),
    );
  do {
    guardedPath(path);
    if (checkStore(path, rw) !== "ok") return "foreign";
    const before = files();
    const [main, wal, journal] = before;
    if (!main) return "foreign";
    let result: Probe;
    try {
      result = probeOnce(path, main, wal?.size ?? 0n, journal?.size ?? 0n, deadline);
    } catch (error) {
      result = error instanceof SnapshotChanged ? "retry" : isBusy(error) ? "busy" : "foreign";
    }
    if (
      result !== "retry" &&
      files().every((file, i) => {
        const old = before[i];
        return file && old ? stamp(file) === stamp(old) : file === old;
      })
    )
      return result;
  } while (Date.now() < deadline);
  return "busy";
}
function refusal(p: Probe): LineageOpenError {
  if (p === "large-wal-schema-change") return { ...E_BAD, action: A.checkpoint };
  if (p === "busy") return E_LOCK;
  if (p === "legacy") return E_OUT;
  return p === "future" ? E_FUT : E_BAD;
}
function createZero(path: string): "ok" | "exists" | "bad" {
  try {
    const fd = fs.openSync(path, O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    return "ok";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "bad";
  }
}
function hardenFiles(path: string): void {
  for (const s of ["", "-wal", "-shm"]) {
    const [p, i2] = [`${path}${s}`, statP(`${path}${s}`, true)];
    if (i2 !== null && i2 !== false && owned(i2) && Number(i2.mode & 0o777n) !== 0o600)
      safe(() => fs.chmodSync(p, 0o600), undefined);
  }
}
function prepareWriter(path: string, deadline: number): Probe | LineageOpenError {
  if (!isPrivateExistingDir(dirname(path))) return E_DIR;
  const check = checkStore(path, "w");
  if (check === "unsafe" || (check === "missing" && createZero(path) === "bad")) return E_BAD;
  const main = statP(path, true);
  if (main === false || main === null || checkStore(path, "w") !== "ok") return E_BAD;
  return main.size === 0n ? "empty-wal" : probeExistingFile(path, "w", deadline);
}

function openBackoff(path: string, busy: number, now: number): SafeWriterResult {
  const deadline = Date.now() + Math.max(busy, 1);
  for (let i = 0; i <= BACKOFF.length; i++) {
    if (i > 0) {
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      Atomics.wait(SLEEPER, 0, 0, Math.min(BACKOFF[i - 1] as number, rem));
    }
    const p = prepareWriter(path, deadline);
    if (typeof p !== "string") return p;
    const current = p === "v4-wal" || p === "v4-non-wal";
    if (!current && p !== "legacy" && p !== "empty-wal") return refusal(p);
    const sl = current ? busy : Math.max(1, Math.min(deadline - Date.now(), Math.ceil(busy / 3)));
    try {
      const store = current
        ? openExistingStore(path, { busyTimeoutMs: sl })
        : st.openStateStore(path, { busyTimeoutMs: sl, nowMs: now });
      try {
        if (!current) hardenFiles(path);
        if (sl !== busy) store.db.exec(`PRAGMA busy_timeout=${busy}`);
        return { kind: "ok", store };
      } catch (error) {
        store.close();
        throw error;
      }
    } catch (error) {
      if (current || !isBusy(error)) return classifyLineageOpenError(error);
    }
  }
  return E_LOCK;
}
/** Opens an existing v4 lineage.db on the WAL-free fast path, or creates/migrates it at 0600. */
export function openOrCreateLineageStore(
  raw: string,
  opts: OpenLineageOptions = {},
): SafeWriterResult {
  const path = lineagePath(raw);
  if (path === undefined) return E_BAD;
  const [busy, now] = [
    opts.busyTimeoutMs ?? DEFAULT_LINEAGE_BUSY_TIMEOUT_MS,
    opts.nowMs ?? Date.now(),
  ];
  if (statP(path, true) === null && !ensureDir(dirname(path))) return E_DIR;
  try {
    return openBackoff(path, busy, now);
  } catch (error) {
    return classifyLineageOpenError(error);
  }
}
/** Hardened reader: short-circuits ENOENT with 0 sidecars, rejects symlinks/FIFOs/hard-links/0644. */
export function openSafeLineageReader(
  raw: string,
  opts: Pick<OpenLineageOptions, "busyTimeoutMs"> = {},
): SafeReaderResult {
  const path = lineagePath(raw);
  if (path === undefined) return E_BAD;
  const s = statP(path, true);
  if (s === null || s === false) return s === null ? { kind: "missing" } : E_BAD;
  if (!isPrivateExistingDir(dirname(path))) return E_DIR;
  const c = checkStore(path, "r");
  if (c !== "ok") return c === "missing" ? { kind: "missing" } : E_BAD;
  const busy = opts.busyTimeoutMs ?? DEFAULT_LINEAGE_BUSY_TIMEOUT_MS;
  try {
    const p = probeExistingFile(path, "r", Date.now() + busy);
    if (p !== "v4-wal" && p !== "v4-non-wal") return refusal(p);
    return { kind: "ok", store: st.openStateReader(path, { busyTimeoutMs: busy }) };
  } catch (e) {
    return classifyLineageOpenError(e);
  }
}
