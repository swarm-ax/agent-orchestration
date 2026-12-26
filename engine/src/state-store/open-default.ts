// Safe lazy-on-write opener and hardened reader for lineage.db (#617 S1a): POSIX 0600 files,
// owner non-world-writable parent dirs, WAL-free steady-state fast path, 750ms CLI busy timeout.
import * as fs from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { openExistingStore } from "./existing-store.ts";
import { guardedPath } from "./handle-guard.ts";
import { isPrivateExistingDir } from "./path.ts";
import { STATE_STORE_SCHEMA_VERSION } from "./schema.ts";
import * as st from "./store.ts";

export const DEFAULT_LINEAGE_BUSY_TIMEOUT_MS = 750;
const BACKOFF = [25, 50, 100] as const;
const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
const EMPTY_META = "State-store metadata row is missing (tables: )";
const { O_CREAT, O_EXCL, O_NOFOLLOW, O_RDWR } = fs.constants;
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
const isEmpty = (e: unknown) =>
  safe(() => e instanceof st.SchemaVersionError && Number.isNaN(e.found), false) &&
  msgStarts(e, EMPTY_META);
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
function probeNonWal(path: string, busy: number): "legacy" | "future" | "empty" | "busy" | "other" {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec(`PRAGMA busy_timeout=${busy}`);
    const v = st.readSchemaVersion(db);
    if (isLegacy(v)) return "legacy";
    return Number.isFinite(v) && v > STATE_STORE_SCHEMA_VERSION ? "future" : "other";
  } catch (e) {
    return isBusy(e) ? "busy" : isEmpty(e) ? "empty" : "other";
  } finally {
    safe(() => db?.close(), undefined);
  }
}
function canMigrate(path: string, e: unknown, busy: number): "migrate" | "busy" | "future" | "no" {
  if (safe(() => e instanceof st.SchemaVersionError && isLegacy(e.found), false) || isEmpty(e))
    return "migrate";
  if (!msgStarts(e, "State writer needs WAL")) return "no";
  const p = probeNonWal(path, busy);
  return p === "busy" || p === "future" ? p : p === "other" ? "no" : "migrate";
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
  if (!isPrivateExistingDir(dirname(path))) return E_DIR;
  const c = checkStore(path, "w");
  const cr = c === "missing" ? createZero(path) : "ok";
  if (c === "unsafe" || cr === "bad" || (cr === "exists" && checkStore(path, "w") !== "ok"))
    return E_BAD;
  const sz = statP(path, true);
  return sz !== null && sz !== false && sz.size > 0n ? "nonempty" : "empty";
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
          if (m === "busy") {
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
      const store = st.openStateStore(path, { busyTimeoutMs: sl, nowMs: now });
      return (hardenFiles(path), done(store, sl));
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
  const path = lineagePath(raw);
  if (path === undefined) return E_BAD;
  const [busy, now] = [
    opts.busyTimeoutMs ?? DEFAULT_LINEAGE_BUSY_TIMEOUT_MS,
    opts.nowMs ?? Date.now(),
  ];
  const run = (attempt: number): SafeWriterResult => {
    const tryFast = (): SafeWriterResult => {
      if (!isPrivateExistingDir(dirname(path))) return E_DIR;
      const c = checkStore(path, "w");
      if (c !== "ok") return c === "missing" && attempt < 2 ? run(attempt + 1) : E_BAD;
      try {
        return { kind: "ok", store: openExistingStore(path, { busyTimeoutMs: busy }) };
      } catch (e) {
        const m = canMigrate(path, e, busy);
        if (m === "migrate") return openBackoff(path, busy, now);
        return m === "busy" ? E_LOCK : m === "future" ? E_FUT : classifyLineageOpenError(e);
      }
    };
    const ex = statP(path, true);
    if (ex === false) return E_BAD;
    if (ex !== null && ex.size > 0n) return tryFast();
    if (!ensureDir(dirname(path))) return E_DIR;
    const cr = ex === null ? createZero(path) : "exists";
    if (cr === "bad" || (cr === "ok" && checkStore(path, "w") !== "ok")) return E_BAD;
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
  const path = lineagePath(raw);
  if (path === undefined) return E_BAD;
  const s = statP(path, true);
  if (s === null || s === false) return s === null ? { kind: "missing" } : E_BAD;
  if (!isPrivateExistingDir(dirname(path))) return E_DIR;
  const c = checkStore(path, "r");
  if (c !== "ok") return c === "missing" ? { kind: "missing" } : E_BAD;
  const busy = opts.busyTimeoutMs ?? DEFAULT_LINEAGE_BUSY_TIMEOUT_MS;
  try {
    return { kind: "ok", store: st.openStateReader(path, { busyTimeoutMs: busy }) };
  } catch (e) {
    const p = msgStarts(e, "State reader requires WAL") ? probeNonWal(path, busy) : "other";
    if (p === "legacy") return E_OUT;
    return p === "future" ? E_FUT : p === "busy" ? E_LOCK : classifyLineageOpenError(e);
  }
}
