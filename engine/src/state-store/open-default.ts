// Safe lazy-on-write opener and hardened reader for lineage.db (#617 S1a): POSIX 0600 files,
// owner non-world-writable parent dirs, WAL-free steady-state fast path, 750ms CLI busy timeout.
import * as fs from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { openExistingStore } from "./existing-store.ts";
import { isPrivateExistingDir } from "./path.ts";
import * as st from "./store.ts";

export const DEFAULT_LINEAGE_BUSY_TIMEOUT_MS = 750;
const BACKOFF = [25, 50, 100] as const;
const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
export const LINEAGE_ACTIONS = {
  unreadable:
    "inspect or move lineage.db, lineage.db-wal and lineage.db-shm aside so the next write recreates a clean v4 store",
  outdated: "let the next review-round or land-check writer migrate the store to v4",
  unsupported: "upgrade the agent-orchestration skill/engine to match the store schema",
  locked: "retry after concurrent writers finish; the current round/merge stands",
  unsafeDir:
    "place --ledger inside a private 0700 directory or set AO_DAEMON_STATE_STORE to a private path",
} as const;

type OpenReason =
  | "state-store-unavailable"
  | "state-store-outdated"
  | "state-store-unsupported"
  | "state-store-locked"
  | "unsafe-dir";
export type LineageOpenError = {
  readonly kind: "error";
  readonly reason: OpenReason;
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

const fail = (reason: OpenReason, cause: string, action: string): LineageOpenError => ({
  kind: "error",
  reason,
  cause,
  action,
});
const bad = () =>
  fail("state-store-unavailable", "the state store cannot be opened", LINEAGE_ACTIONS.unreadable);
const unsafeDir = () =>
  fail("unsafe-dir", "derived state store directory is not private", LINEAGE_ACTIONS.unsafeDir);
const lstat = (p: string) => fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
const isLegacyVer = (v: number) => v === 1 || v === 2 || v === 3;
const safe = <T>(fn: () => T, fb: T): T => {
  try {
    return fn();
  } catch {
    return fb;
  }
};
const isBusy = (e: unknown) => safe(() => st.sqliteCode(e) === 5 || st.sqliteCode(e) === 6, false);

function entryOk(s: fs.BigIntStats, rw: "r" | "w"): boolean {
  if (!s.isFile() || s.nlink !== 1n) return false;
  const uid = process.getuid?.();
  if (uid === undefined) return true;
  const p = Number(s.mode & 0o777n);
  const okMode = rw === "w" ? (p & 0o677) === 0o600 : (p & 0o077) === 0 && (p & 0o400) === 0o400;
  return s.uid === BigInt(uid) && okMode;
}

function checkStore(path: string, rw: "r" | "w"): "missing" | "ok" | "unsafe" {
  const fl = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  for (const s of ["", "-wal", "-shm"]) {
    const p = `${path}${s}`;
    const b = lstat(p);
    if (b === undefined) {
      if (s === "") return "missing";
      continue;
    }
    if (!entryOk(b, rw)) return "unsafe";
    let fd: number;
    try {
      fd = fs.openSync(p, fl);
    } catch (e) {
      const noEnt = (e as NodeJS.ErrnoException).code === "ENOENT";
      if (noEnt && s !== "") continue;
      return noEnt ? "missing" : "unsafe";
    }
    try {
      const f = fs.fstatSync(fd, { bigint: true });
      if (!entryOk(f, rw) || f.dev !== b.dev || f.ino !== b.ino) return "unsafe";
    } finally {
      fs.closeSync(fd);
    }
  }
  return "ok";
}

/** Pre-validates a derived store and sidecars before review-pack takes an in-memory snapshot. */
export function validateSnapshotFiles(path: string): "missing" | "ok" | "unsafe" {
  if (lstat(path) === undefined) return "missing";
  return isPrivateExistingDir(dirname(path)) ? checkStore(path, "r") : "unsafe";
}

function ensureDir(dir: string): boolean {
  if (fs.statSync(dir, { throwIfNoEntry: false }) !== undefined) return isPrivateExistingDir(dir);
  const todo: string[] = [];
  for (let c = dir; fs.statSync(c, { throwIfNoEntry: false }) === undefined; c = dirname(c)) {
    todo.push(c);
    if (dirname(c) === c) return false;
  }
  for (let i = todo.length - 1; i >= 0; i--) {
    const m = todo[i] as string;
    const made = safe(() => (fs.mkdirSync(m, i === 0 ? 0o700 : 0o777), true), false);
    if (!made && fs.statSync(m, { throwIfNoEntry: false }) === undefined) return false;
  }
  return isPrivateExistingDir(dir);
}

/** Maps a state-store open error into its fixed cause and action (never leaks raw error text). */
export function classifyLineageOpenError(e: unknown): LineageOpenError {
  if (isBusy(e))
    return fail("state-store-locked", "the state store is locked", LINEAGE_ACTIONS.locked);
  return safe(() => {
    if (!(e instanceof st.SchemaVersionError)) return bad();
    if (isLegacyVer(e.found))
      return fail(
        "state-store-outdated",
        "the state store predates the v4 lineage tables",
        LINEAGE_ACTIONS.outdated,
      );
    return Number.isFinite(e.found) && e.found > e.expected
      ? fail(
          "state-store-unsupported",
          "the state store has a newer or unknown schema",
          LINEAGE_ACTIONS.unsupported,
        )
      : bad();
  }, bad());
}

function canMigrate(path: string, e: unknown): boolean {
  if (safe(() => e instanceof st.SchemaVersionError && isLegacyVer(e.found), false)) return true;
  if (!safe(() => e instanceof Error && e.message.startsWith("State writer needs WAL"), false))
    return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return safe(() => isLegacyVer(st.readSchemaVersion(db)), false);
  } finally {
    db.close();
  }
}

function openBackoff(path: string, busy: number, now: number): SafeWriterResult {
  const uid = process.getuid?.();
  let last: unknown;
  for (let i = 0; i <= BACKOFF.length; i++) {
    const delay = BACKOFF[i - 1];
    if (delay !== undefined) {
      Atomics.wait(SLEEPER, 0, 0, delay);
      if ((lstat(path)?.size ?? 0n) > 0n && checkStore(path, "w") === "ok") {
        try {
          return { kind: "ok", store: openExistingStore(path, { busyTimeoutMs: busy }) };
        } catch (e) {
          if (!isBusy(e)) return classifyLineageOpenError(e);
        }
      }
    }
    try {
      const store = st.openStateStore(path, { busyTimeoutMs: busy, nowMs: now });
      for (const s of ["", "-wal", "-shm"]) {
        const i2 = fs.lstatSync(`${path}${s}`, { throwIfNoEntry: false });
        const own =
          i2?.isFile() === true && i2.nlink === 1 && (uid === undefined || i2.uid === uid);
        if (own && (i2.mode & 0o777) !== 0o600) fs.chmodSync(`${path}${s}`, 0o600);
      }
      return { kind: "ok", store };
    } catch (e) {
      last = e;
      if (!isBusy(e)) break;
    }
  }
  return classifyLineageOpenError(last);
}

/** Opens an existing v4 lineage.db on the WAL-free fast path, or creates/migrates it at 0600. */
export function openOrCreateLineageStore(
  path: string,
  opts: OpenLineageOptions = {},
): SafeWriterResult {
  const [busy, now] = [
    opts.busyTimeoutMs ?? DEFAULT_LINEAGE_BUSY_TIMEOUT_MS,
    opts.nowMs ?? Date.now(),
  ];
  const tryFast = (): SafeWriterResult => {
    if (!isPrivateExistingDir(dirname(path))) return unsafeDir();
    const c = checkStore(path, "w");
    if (c !== "ok") return c === "unsafe" ? bad() : openOrCreateLineageStore(path, opts);
    try {
      return { kind: "ok", store: openExistingStore(path, { busyTimeoutMs: busy }) };
    } catch (e) {
      return canMigrate(path, e) ? openBackoff(path, busy, now) : classifyLineageOpenError(e);
    }
  };
  const existing = lstat(path);
  if (existing !== undefined && existing.size > 0n) return tryFast();
  if (!ensureDir(dirname(path))) return unsafeDir();
  if (existing === undefined) {
    try {
      const fl =
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW;
      const fd = fs.openSync(path, fl, 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return bad();
      if ((lstat(path)?.size ?? 0n) > 0n) return tryFast();
      if (checkStore(path, "w") !== "ok") return bad();
    }
  } else if (checkStore(path, "w") !== "ok") return bad();
  return openBackoff(path, busy, now);
}

/** Hardened reader: short-circuits ENOENT with 0 sidecars, rejects symlinks/FIFOs/hard-links/0644. */
export function openSafeLineageReader(
  path: string,
  opts: Pick<OpenLineageOptions, "busyTimeoutMs"> = {},
): SafeReaderResult {
  if (lstat(path) === undefined) return { kind: "missing" };
  if (!isPrivateExistingDir(dirname(path))) return unsafeDir();
  const c = checkStore(path, "r");
  if (c !== "ok") return c === "missing" ? { kind: "missing" } : bad();
  const busyTimeoutMs = opts.busyTimeoutMs ?? DEFAULT_LINEAGE_BUSY_TIMEOUT_MS;
  try {
    return { kind: "ok", store: st.openStateReader(path, { busyTimeoutMs }) };
  } catch (e) {
    return classifyLineageOpenError(e);
  }
}
