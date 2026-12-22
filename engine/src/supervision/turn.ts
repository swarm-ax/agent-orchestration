// The fleet supervisor's operator turn (#615): one tokenized TTL lease per plans dir, in Python's
// format and files, so `orch.py operator-turn status|verify|release|break --resource R` works on
// it: `<assets dir>/operator-turns/<sha256(R)[:32]>.json` and `….audit.jsonl` beside it.
// - Each read-modify-replace runs under a TypeScript-only lock, BEGIN IMMEDIATE on the SQLite file
//   `<lease>.sqlite-lock`: the kernel drops it when its holder exits, a leftover file is reused,
//   and one busy for 1 s refuses the turn. Python's flock is on another file, so a manual
//   `operator-turn break` can race one acquire or release (#615 decision 1).
// - A live lease refuses the turn; an expired one is taken over and audited `expired-recovered`.
//   Release removes only this turn's lease, reports one broken or taken over meanwhile, and
//   refuses an expired one, as Python does. Only takeovers and failed, aborted or drifted turns
//   write audit rows, whole and before the lease changes, so a failed audit write changes no lease.
// - Nothing is read or written through a symlink, FIFO or device. The dir, with `.` and `..`
//   resolved, must be a real dir and the lock file ours and writable (SQLite opens others
//   read-only, which locks nothing). These, an unusable lock and a lease `_read` refuses throw.
// - Caveats: the lock needs working POSIX record locks (not some NFS setups), and a process that
//   dies holding the turn leaves no audit row until the lease is taken over or broken.
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { pythonRegex } from "../parity/regex.ts";
import { readBounded } from "./plans.ts";
import { writeAtomic } from "./state.ts";
import { parseInstant, pyDumps, shown } from "./text.ts";

const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_RDWR, O_WRONLY } = fs.constants;
// Python `str.isprintable()`, as `_read` checks the lease texts.
const PRINTABLE = pythonRegex(String.raw`^(?:[^\p{C}\p{Z}]| )*\Z`, "u");
const DIGEST = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
const LOCK_WAIT_MS = 1000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** An operational problem with the turn files; the message is its repair. */
export class TurnError extends Error {}
/** The turn expired before it was released; the next run takes it over. */
export class TurnExpired extends TurnError {}

interface Lease {
  acquired_at: string;
  expires_at: string;
  fingerprint: string | null;
  operation: string;
  owner: string;
  token_sha256: string;
}

export interface TurnRequest {
  /** `<assets dir>/operator-turns`, Python's default `--state-dir`. */
  dir: string;
  resource: string;
  owner: string;
  operation: string;
  ttlSeconds: number;
  fingerprint: string | null;
  nowMs: number;
}

export interface HeldTurn {
  request: TurnRequest;
  lease: Lease;
  /** Only this process knows it; give it as `--token=TOKEN`, since it may start with `-`. */
  token: string;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const errno = (error: unknown): unknown => (error as NodeJS.ErrnoException).code;
const notRegular = (path: string): TurnError =>
  new TurnError(`${path} is not a regular file; remove it`);
const notWritable = (path: string): TurnError =>
  new TurnError(`${path} is not writable (or readable) by you; chmod 600 or remove it`);
const fail = (error: TurnError): never => {
  throw error;
};

function turnPaths(dir: string, resource: string): Record<"state" | "audit" | "lock", string> {
  const stem = `${resolve(dir)}/${sha256(resource).slice(0, 32)}`;
  return { state: `${stem}.json`, audit: `${stem}.audit.jsonl`, lock: `${stem}.json.sqlite-lock` };
}

/** A regular file opened without following a link or blocking; undefined when it is absent. */
function openPlain(path: string, flags: number): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(path, flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
  } catch (error) {
    if (errno(error) === "ENOENT") return undefined;
    if (["ELOOP", "ENXIO", "EISDIR"].includes(String(errno(error)))) throw notRegular(path);
    if (errno(error) === "EACCES") throw notWritable(path);
    throw error;
  }
  if (fs.fstatSync(fd).isFile()) return fd;
  fs.closeSync(fd);
  throw notRegular(path);
}

/** Python `_read`: the lease and its expiry in ms, undefined when absent; one it refuses throws. */
function readLease(path: string, resource: string): { lease: Lease; expires: number } | undefined {
  const fd = openPlain(path, O_RDONLY);
  if (fd === undefined) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(readBounded(fd, 65536)?.toString("utf8") ?? "");
  } catch {
    data = undefined;
  } finally {
    fs.closeSync(fd);
  }
  const row = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  const { owner, operation, acquired_at, expires_at, fingerprint = null, token_sha256 } = row;
  const lease = { acquired_at, expires_at, fingerprint, operation, owner, token_sha256 } as Lease;
  const expiry = parseInstant(expires_at);
  const texts = [owner, operation, acquired_at, expires_at, fingerprint ?? ""];
  if (
    texts.every((value) => typeof value === "string" && PRINTABLE.test(value)) &&
    typeof token_sha256 === "string" &&
    DIGEST.test(token_sha256) &&
    expiry?.offset === true
  )
    return { lease, expires: expiry.micros / 1000 };
  throw new TurnError(
    `the lease ${path} is unreadable; run orch.py operator-turn break --resource ${resource} --reason TEXT`,
  );
}

/** The lock file's identity, once it is a regular file this user owns and can write. */
function lockFile(lock: string): fs.Stats {
  const fd = openPlain(lock, O_RDWR | O_CREAT) ?? fail(notRegular(lock));
  try {
    const info = fs.fstatSync(fd);
    if (info.uid !== process.getuid?.()) throw new TurnError(`${lock} is not yours; remove it`);
    return info;
  } finally {
    fs.closeSync(fd);
  }
}

/** BEGIN IMMEDIATE, retried while busy; false once another process held it for LOCK_WAIT_MS. */
function begin(db: DatabaseSync, lock: string): boolean {
  for (const end = performance.now() + LOCK_WAIT_MS; ; Atomics.wait(sleeper, 0, 0, 20)) {
    try {
      db.exec("BEGIN IMMEDIATE");
      return true;
    } catch (error) {
      const code = (error as { errcode?: unknown }).errcode;
      if (code !== 5 && code !== 6) throw unusable(lock, error);
      if (performance.now() >= end) return false;
    }
  }
}

const unusable = (lock: string, error: unknown): TurnError =>
  new TurnError(
    `${lock} is not a usable SQLite lock (${error instanceof Error ? error.message : String(error)}); remove ${lock}, it holds no state`,
  );

/** `work` under the lock, or "busy"; our fd is closed first, as closing any drops our locks. */
function locked<T>(lock: string, work: () => T): T | "busy" {
  const before = lockFile(lock);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(`${pathToFileURL(lock).href}?mode=rw`, { timeout: 0 });
  } catch (error) {
    throw unusable(lock, error);
  }
  try {
    const after = fs.lstatSync(lock, { throwIfNoEntry: false });
    if (after?.isFile() !== true || after.ino !== before.ino || after.dev !== before.dev)
      throw notRegular(lock);
    if ((after.mode & 0o200) === 0) throw notWritable(lock);
    return begin(db, lock) ? work() : "busy";
  } finally {
    db.close();
  }
}

function ensureDir(dir: string): void {
  const path = resolve(dir);
  try {
    fs.mkdirSync(path, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(path).isDirectory()) return;
  } catch (error) {
    if (typeof errno(error) !== "string") throw error;
  }
  throw new TurnError(`${path} is not a directory; replace it with one, not a link`);
}

type Row = Readonly<Record<string, string | number | boolean | null>>;

/** Python `json.dumps(row, sort_keys=True)` of a flat row. */
function pyRow(row: Row): string {
  const keys = Object.keys(row).sort();
  return `{${keys.map((key) => `${pyDumps(key)}: ${pyDumps(row[key] ?? null)}`).join(", ")}}`;
}

/** `isoformat(timespec="seconds")` of a UTC instant. */
const stamp = (ms: number): string =>
  new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19) + "+00:00";

function auditRow(event: string, resource: string, ts: string, lease: Lease, extra: Row) {
  const { owner, operation, acquired_at, expires_at, fingerprint } = lease;
  const row = { ts, event, resource, owner, operation, acquired_at, expires_at, fingerprint };
  return pyRow({ ...row, ...extra }) + "\n";
}

/** `rows` appended whole to the audit log, then `change`; a failed append is undone and throws. */
function audited(path: string, rows: string, change: () => void): void {
  const fd = openPlain(path, O_WRONLY | O_APPEND | O_CREAT) ?? fail(notRegular(path));
  const bytes = new TextEncoder().encode(rows);
  let start = 0;
  let at = 0;
  try {
    start = fs.fstatSync(fd).size;
    while (at < bytes.length) {
      const wrote = fs.writeSync(fd, bytes, at);
      if (wrote < 1) throw new Error("the write took no bytes");
      at += wrote;
    }
  } catch (error) {
    if (at > 0 && fs.fstatSync(fd).size === start + at) fs.ftruncateSync(fd, start);
    throw new TurnError(
      `could not write the audit log ${path} (${(error as Error).message}); the lease is unchanged; free disk space or raise the file size limit, then rerun`,
    );
  } finally {
    fs.closeSync(fd);
  }
  change();
}

/** Take the turn, or say who holds it; a problem with the turn files throws a TurnError. */
export function acquireTurn(request: TurnRequest): { turn: HeldTurn } | { refused: string } {
  ensureDir(request.dir);
  const { state, audit, lock } = turnPaths(request.dir, request.resource);
  const { nowMs, owner, resource, fingerprint, operation } = request;
  const now = stamp(nowMs);
  const got = locked(lock, () => {
    const stored = readLease(state, resource);
    const old = stored?.lease;
    if (old !== undefined && (stored?.expires ?? 0) > nowMs)
      return { refused: `held by ${shown(old.owner, 80)} until ${old.expires_at}` };
    const token = randomBytes(24).toString("base64url");
    const expires_at = stamp(nowMs + request.ttlSeconds * 1000);
    const token_sha256 = sha256(token);
    const lease = { acquired_at: now, expires_at, fingerprint, operation, owner, token_sha256 };
    const replace = (): void => writeAtomic(state, pyRow({ ...lease }) + "\n");
    const recovered = { recovered_by: owner };
    if (old === undefined) replace();
    else audited(audit, auditRow("expired-recovered", resource, now, old, recovered), replace);
    return { turn: { request, lease, token } };
  });
  return got === "busy" ? { refused: `its lock ${lock} is busy` } : got;
}

/** Give the turn back; a note when it was broken or taken over while the tick ran. */
export function releaseTurn(
  turn: HeldTurn,
  outcome: "ok" | "failed" | "aborted",
  fingerprint: string | null,
  nowMs: number,
): string | undefined {
  const { dir, resource, ttlSeconds: ttl_seconds } = turn.request;
  ensureDir(dir);
  const { state, audit, lock } = turnPaths(dir, resource);
  const status = `check orch.py operator-turn status --resource ${resource}`;
  const got = locked(lock, () => {
    const stored = readLease(state, resource);
    if (stored === undefined)
      return `the supervisor turn ${resource} was broken while the tick ran; ${status}`;
    const { lease } = stored;
    if (lease.token_sha256 !== turn.lease.token_sha256)
      return `the supervisor turn ${resource} is now held by ${shown(lease.owner, 80)}; ${status}`;
    if (stored.expires <= nowMs)
      throw new TurnExpired(
        `the supervisor turn ${resource} expired at ${lease.expires_at} before it was released; the next run takes it over, audited as expired-recovered`,
      );
    const drift = fingerprint !== null && fingerprint !== lease.fingerprint;
    const remove = (): void => fs.unlinkSync(state);
    if (outcome === "ok" && !drift) remove();
    else {
      const start = auditRow("acquire", resource, lease.acquired_at, lease, { ttl_seconds });
      const extra = { outcome, drift, released_fingerprint: fingerprint };
      audited(audit, start + auditRow("release", resource, stamp(nowMs), lease, extra), remove);
    }
    return undefined;
  });
  return got === "busy" ? `could not release the supervisor turn ${resource}; ${status}` : got;
}
