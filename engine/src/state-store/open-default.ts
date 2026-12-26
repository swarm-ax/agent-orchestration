// Safe lazy-on-write opener and hardened reader for lineage.db (#617 S1a): POSIX 0600 files,
// owner non-world-writable parent dirs, WAL-free steady-state fast path, 750ms CLI busy timeout.
import * as fs from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { openExistingStore } from "./existing-store.ts";
import { isStoreOpenInProcess, prepareStorePath } from "./open-registry.ts";
import { isPrivateExistingDir } from "./path.ts";
import { STATE_STORE_SCHEMA_VERSION } from "./schema.ts";
import * as st from "./store.ts";

export const DEFAULT_LINEAGE_BUSY_TIMEOUT_MS = 750;
const BACKOFF = [25, 50, 100] as const;
const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
const { O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_RDWR } = fs.constants;
export const LINEAGE_ACTIONS = {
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
const msgStarts = (e: unknown, p: string) =>
  safe(() => e instanceof Error && e.message.startsWith(p), false);
const isNanVer = (e: unknown) =>
  safe(() => e instanceof st.SchemaVersionError && Number.isNaN(e.found), false);
const statP = (p: string, l: boolean) =>
  safe(
    () => (l ? fs.lstatSync : fs.statSync)(p, { bigint: true, throwIfNoEntry: false }) ?? null,
    false as const,
  );
const owned = (s: fs.BigIntStats, uid = process.getuid?.()) =>
  s.isFile() && s.nlink === 1n && (uid === undefined || s.uid === BigInt(uid));
const modeOk = (s: fs.BigIntStats, rw: "r" | "w"): boolean => {
  if (process.getuid === undefined) return true;
  const p = Number(s.mode & 0o7777n);
  return rw === "w" ? (p & 0o7677) === 0o600 : p === 0o400 || p === 0o600;
};
const entryOk = (s: fs.BigIntStats, rw: "r" | "w"): boolean => owned(s) && modeOk(s, rw);
function checkOne(p: string, rw: "r" | "w", aux: boolean): "missing" | "ok" | "unsafe" | "retry" {
  if (isStoreOpenInProcess(p)) return "unsafe";
  const b = statP(p, true);
  if (b === null || b === false) return b === null ? "missing" : "unsafe";
  if (!entryOk(b, rw)) return aux && b.isFile() && b.nlink === 0n ? "retry" : "unsafe";
  let fd: number;
  try {
    fd = fs.openSync(p, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
  }
  try {
    const f = fs.fstatSync(fd, { bigint: true });
    if (entryOk(f, rw) && f.dev === b.dev && f.ino === b.ino) return "ok";
    const mv = f.nlink === 0n || f.dev !== b.dev || f.ino !== b.ino;
    return aux && f.isFile() && modeOk(f, rw) && mv ? "retry" : "unsafe";
  } finally {
    fs.closeSync(fd);
  }
}
function checkStore(path: string, rw: "r" | "w"): "missing" | "ok" | "unsafe" {
  const m = checkOne(path, rw, false);
  if (m !== "ok") return m === "missing" ? "missing" : "unsafe";
  for (const s of ["-wal", "-shm"]) {
    const p = `${path}${s}`;
    let r = checkOne(p, rw, true);
    if (r === "retry") r = checkOne(p, rw, true);
    if (r === "unsafe") return "unsafe";
    const s2 = r === "retry" ? statP(p, true) : null;
    if (s2 === false || (s2 && (!s2.isFile() || !modeOk(s2, rw) || s2.nlink > 1n))) return "unsafe";
  }
  return "ok";
}
const normBusy = (raw: string): { readonly p: string } | "busy" | null => {
  if (isStoreOpenInProcess(raw)) return "busy";
  const p = safe(() => prepareStorePath(raw, false), null);
  return p === null ? null : isStoreOpenInProcess(p) ? "busy" : { p };
};
/** Pre-validates a derived store and sidecars before review-pack takes an in-memory snapshot. */
export function validateSnapshotFiles(raw: string): "missing" | "ok" | "unsafe" | "busy" {
  const n = normBusy(raw);
  if (n === "busy" || n === null) return n ?? "unsafe";
  const path = n.p;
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
const EMPTY_SQL =
  "SELECT name FROM sqlite_master WHERE (type='table' OR name='meta' COLLATE NOCASE) AND substr(name,1,7)!='sqlite_' LIMIT 1";
function probeNonWal(path: string, busy: number) {
  if (isStoreOpenInProcess(path)) return "busy";
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec(`PRAGMA busy_timeout=${busy}`);
    if (db.prepare(EMPTY_SQL).get() === undefined) return "empty";
    const v = st.readSchemaVersion(db);
    if (isLegacy(v)) return "legacy";
    if (v === STATE_STORE_SCHEMA_VERSION)
      return db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal" ? "wal-v4" : "other";
    return Number.isFinite(v) && v > STATE_STORE_SCHEMA_VERSION ? "future" : "other";
  } catch (e) {
    return isBusy(e) ? "busy" : "other";
  } finally {
    safe(() => db?.close(), undefined);
  }
}
function canMigrate(path: string, e: unknown, busy: number) {
  if (safe(() => e instanceof st.SchemaVersionError && isLegacy(e.found), false)) return "migrate";
  if (!isNanVer(e) && !msgStarts(e, "State writer needs WAL")) return "no";
  const p = probeNonWal(path, busy);
  return p === "wal-v4"
    ? "retry-fast"
    : p === "busy" || p === "future"
      ? p
      : p === "other"
        ? "no"
        : "migrate";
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
function validateRetry(path: string): LineageOpenError | "empty" | "nonempty" {
  if (isStoreOpenInProcess(path)) return E_LOCK;
  if (!isPrivateExistingDir(dirname(path))) return E_DIR;
  const c = checkStore(path, "w");
  const cr = c === "missing" ? createZero(path) : "ok";
  if (c === "unsafe" || cr === "bad" || (cr === "exists" && checkStore(path, "w") !== "ok"))
    return E_BAD;
  const sz = statP(path, true);
  return sz !== null && sz !== false && sz.size > 0n ? "nonempty" : "empty";
}
const auxStatOk = (p: string): boolean => {
  const a = statP(p, true);
  if (a === null) return true;
  return a !== false && (entryOk(a, "w") || (a.isFile() && modeOk(a, "w") && a.nlink === 0n));
};
function openGuarded(path: string, sl: number, now: number): st.StateStore {
  const exp = statP(path, true);
  if (exp === null || exp === false || !entryOk(exp, "w")) throw new Error("State store replaced");
  // lstat-only check: opening/closing an independent fd on path or -shm would drop SQLite's POSIX locks.
  const beforeWrite = () => {
    const c = statP(path, true);
    const same = c !== null && c !== false && c.dev === exp.dev && c.ino === exp.ino;
    if (!same || !entryOk(c, "w") || !auxStatOk(`${path}-wal`) || !auxStatOk(`${path}-shm`))
      throw new Error("State store replaced");
  };
  const store = st.openStateStore(path, { busyTimeoutMs: sl, nowMs: now, beforeWrite });
  return (hardenFiles(path), store);
}
function openBackoff(path: string, busy: number, now: number): SafeWriterResult {
  const [deadline, cap] = [Date.now() + Math.max(busy, 1), Math.max(1, Math.ceil(busy / 3))];
  const done = (s: st.StateStore, sl: number): SafeWriterResult => (
    sl !== busy ? s.db.exec(`PRAGMA busy_timeout=${busy}`) : undefined,
    { kind: "ok", store: s }
  );
  let last: unknown;
  for (let i = 0; i <= BACKOFF.length; i++) {
    if (i > 0) {
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      Atomics.wait(SLEEPER, 0, 0, Math.min(BACKOFF[i - 1] as number, rem));
      const vr = validateRetry(path);
      if (typeof vr !== "string") return vr;
      const sl = Math.min(deadline - Date.now(), cap);
      if (sl <= 0) break;
      if (vr === "nonempty") {
        try {
          return done(openExistingStore(path, { busyTimeoutMs: sl }), sl);
        } catch (e) {
          const m = isBusy(e) ? "busy" : canMigrate(path, e, sl);
          if (m === "busy" || m === "retry-fast") {
            last = e;
            continue;
          }
          if (m !== "migrate") return m === "future" ? E_FUT : classifyLineageOpenError(e);
        }
      }
    }
    const sl = Math.min(deadline - Date.now(), cap);
    if (sl <= 0) break;
    try {
      return done(openGuarded(path, sl, now), sl);
    } catch (e) {
      last = e;
      if (!isBusy(e)) break;
    }
  }
  return classifyLineageOpenError(last);
}
/** Opens an existing v4 lineage.db on the WAL-free fast path, or creates/migrates it at 0600. */
export function openOrCreateLineageStore(
  raw: string,
  opts: OpenLineageOptions = {},
): SafeWriterResult {
  const n = normBusy(raw);
  if (n === "busy" || n === null) return n === "busy" ? E_LOCK : E_BAD;
  const path = n.p;
  const [busy, now] = [
    opts.busyTimeoutMs ?? DEFAULT_LINEAGE_BUSY_TIMEOUT_MS,
    opts.nowMs ?? Date.now(),
  ];
  const run = (attempt: number): SafeWriterResult => {
    if (isStoreOpenInProcess(path)) return E_LOCK;
    const tryFast = (): SafeWriterResult => {
      if (!isPrivateExistingDir(dirname(path))) return E_DIR;
      const c = checkStore(path, "w");
      if (c !== "ok") return c === "missing" && attempt < 2 ? run(attempt + 1) : E_BAD;
      try {
        return { kind: "ok", store: openExistingStore(path, { busyTimeoutMs: busy }) };
      } catch (e) {
        const m = canMigrate(path, e, busy);
        if (m === "retry-fast" && attempt < 2) return run(attempt + 1);
        if (m === "migrate") return openBackoff(path, busy, now);
        return m === "busy" ? E_LOCK : m === "future" ? E_FUT : classifyLineageOpenError(e);
      }
    };
    const ex = statP(path, true);
    if (ex === false) return E_BAD;
    if (ex !== null && ex.size > 0n) return tryFast();
    if (!ensureDir(dirname(path))) return E_DIR;
    const cr = ex === null ? createZero(path) : "exists";
    if (cr === "bad") return E_BAD;
    if (cr === "exists") {
      const s2 = statP(path, true);
      if (s2 !== null && s2 !== false && s2.size > 0n) return tryFast();
      if (checkStore(path, "w") !== "ok") return E_BAD;
    }
    return openBackoff(path, busy, now);
  };
  return run(0);
}
/** Hardened reader: short-circuits ENOENT with 0 sidecars, rejects symlinks/FIFOs/hard-links/0644. */
export function openSafeLineageReader(
  raw: string,
  opts: Pick<OpenLineageOptions, "busyTimeoutMs"> = {},
): SafeReaderResult {
  const n = normBusy(raw);
  if (n === "busy" || n === null) return n === "busy" ? E_LOCK : E_BAD;
  const path = n.p;
  const busy = opts.busyTimeoutMs ?? DEFAULT_LINEAGE_BUSY_TIMEOUT_MS;
  const step = (retry: boolean): SafeReaderResult => {
    if (isStoreOpenInProcess(path)) return E_LOCK;
    const s = statP(path, true);
    if (s === null || s === false) return s === null ? { kind: "missing" } : E_BAD;
    if (!isPrivateExistingDir(dirname(path))) return E_DIR;
    const c = checkStore(path, "r");
    if (c !== "ok") return c === "missing" ? { kind: "missing" } : E_BAD;
    try {
      return { kind: "ok", store: st.openStateReader(path, { busyTimeoutMs: busy }) };
    } catch (e) {
      const p = msgStarts(e, "State reader requires WAL") ? probeNonWal(path, busy) : "other";
      if ((isBusy(e) || p === "wal-v4" || p === "busy") && retry)
        return (Atomics.wait(SLEEPER, 0, 0, BACKOFF[0]), step(false));
      if (p === "legacy") return E_OUT;
      return p === "future" ? E_FUT : p === "busy" ? E_LOCK : classifyLineageOpenError(e);
    }
  };
  return step(true);
}
