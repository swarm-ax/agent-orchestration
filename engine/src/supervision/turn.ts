// The fleet supervisor's operator turn (#615): one tokenized TTL lease per plans dir, in the files
// `orch.py operator-turn status|acquire|renew|verify|release|break --resource R` uses, so a human
// can inspect, verify, release or break it: `<assets dir>/operator-turns/<sha256(R)[:32]>.json`
// (Python's format: sorted keys, only the token's SHA-256) and `….audit.jsonl` beside it.
// - The lock around each read-modify-replace is TypeScript only: BEGIN IMMEDIATE on a SQLite file
//   `<lease>.sqlite-lock`, never held while the tick works. The kernel drops it when its holder
//   exits, so no pid can hold it forever, and a lock file left behind is simply reused. Python
//   takes flock on another file, so a manual `orch.py operator-turn break` can race one acquire or
//   release; that is accepted (#615 decision 1). A lock still busy after 1 s refuses the turn.
// - A live lease held by anyone refuses the turn; an expired one is taken over and audited as
//   `expired-recovered`, as Python's acquire does. Release removes only this turn's own lease and
//   reports one that was broken or taken over meanwhile.
// - A routine turn (outcome ok, no fingerprint drift) leaves no audit rows, so a quiet tick adds
//   nothing; a failed, aborted or drifted turn writes its acquire and release rows at release.
// - Nothing is read or written through a symlink, FIFO or device: each is an error naming the
//   path to remove, and the operator-turns dir must be a real directory.
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { pythonRegex } from "../parity/regex.ts";
import { readBounded } from "./plans.ts";
import { writeAtomic } from "./state.ts";
import { pyDumps, shown } from "./text.ts";

const { O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = fs.constants;
// Python `str.isprintable()`, as `_read` checks the lease texts.
const PRINTABLE = pythonRegex(String.raw`^(?:[^\p{C}\p{Z}]| )*\Z`, "u");
const DIGEST = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
const ISO = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})\Z`,
);
const LOCK_WAIT_MS = 1000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** An operational problem with the turn files; the message is its repair. */
export class TurnError extends Error {}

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
  /** Only this process knows it; `orch.py operator-turn verify|release --token` accepts it. */
  token: string;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const errno = (error: unknown): unknown => (error as NodeJS.ErrnoException).code;
const notRegular = (path: string): TurnError =>
  new TurnError(`${path} is not a regular file; remove it`);

function turnPaths(dir: string, resource: string): Record<"state" | "audit" | "lock", string> {
  const stem = `${dir.endsWith("/") ? dir.slice(0, -1) : dir}/${sha256(resource).slice(0, 32)}`;
  return { state: `${stem}.json`, audit: `${stem}.audit.jsonl`, lock: `${stem}.json.sqlite-lock` };
}

/** A regular file opened without following a link or blocking; undefined when absent (or, with O_EXCL, present). */
function openPlain(path: string, flags: number): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(path, flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
  } catch (error) {
    if (errno(error) === "ENOENT" || errno(error) === "EEXIST") return undefined;
    if (["ELOOP", "ENXIO", "EISDIR"].includes(String(errno(error)))) throw notRegular(path);
    throw error;
  }
  if (fs.fstatSync(fd).isFile()) return fd;
  fs.closeSync(fd);
  throw notRegular(path);
}

const text = (value: unknown): value is string =>
  typeof value === "string" && PRINTABLE.test(value);

/** Python `_read`: the lease, undefined when it is absent; a lease it would refuse is an error. */
function readLease(path: string, resource: string): Lease | undefined {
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
  const { owner, operation, acquired_at, expires_at, fingerprint, token_sha256 } = row;
  if (
    text(owner) &&
    text(operation) &&
    text(acquired_at) &&
    text(expires_at) &&
    ISO.test(expires_at) &&
    (fingerprint === undefined || fingerprint === null || text(fingerprint)) &&
    typeof token_sha256 === "string" &&
    DIGEST.test(token_sha256)
  )
    return {
      acquired_at,
      expires_at,
      fingerprint: fingerprint ?? null,
      operation,
      owner,
      token_sha256,
    };
  throw new TurnError(
    `the lease ${path} is unreadable; run orch.py operator-turn break --resource ${resource} --reason TEXT`,
  );
}

/** Run `work` under the SQLite lock, or "busy" once another process held it for LOCK_WAIT_MS. */
function locked<T>(lock: string, work: () => T): T | "busy" {
  const created = openPlain(lock, O_WRONLY | O_CREAT | O_EXCL);
  if (created !== undefined) fs.closeSync(created);
  const before = fs.lstatSync(lock);
  if (!before.isFile()) throw notRegular(lock);
  const db = new DatabaseSync(`${pathToFileURL(lock).href}?mode=rw`, { timeout: 0 });
  try {
    const after = fs.lstatSync(lock, { throwIfNoEntry: false });
    if (after?.isFile() !== true || after.ino !== before.ino || after.dev !== before.dev)
      throw notRegular(lock);
    for (const end = performance.now() + LOCK_WAIT_MS; ; Atomics.wait(sleeper, 0, 0, 20)) {
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        const code = (error as { errcode?: unknown }).errcode;
        if (code !== 5 && code !== 6) throw error;
        if (performance.now() >= end) return "busy";
      }
    }
    return work();
  } finally {
    db.close();
  }
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory())
    throw new TurnError(`${dir} is not a directory; replace it with a directory`);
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

function appendAudit(path: string, rows: string): void {
  const fd = openPlain(path, O_WRONLY | O_APPEND | O_CREAT);
  if (fd === undefined) throw notRegular(path);
  try {
    fs.writeSync(fd, rows);
  } finally {
    fs.closeSync(fd);
  }
}

/** Take the turn, or say who holds it; a problem with the turn files throws a TurnError. */
export function acquireTurn(request: TurnRequest): { turn: HeldTurn } | { refused: string } {
  ensureDir(request.dir);
  const { state, audit, lock } = turnPaths(request.dir, request.resource);
  const { nowMs, owner, resource } = request;
  const got = locked(lock, () => {
    const old = readLease(state, resource);
    if (old !== undefined && Date.parse(old.expires_at) > nowMs)
      return { refused: `held by ${shown(old.owner, 80)} until ${old.expires_at}` };
    const token = randomBytes(24).toString("base64url");
    const lease: Lease = {
      acquired_at: stamp(nowMs),
      expires_at: stamp(nowMs + request.ttlSeconds * 1000),
      fingerprint: request.fingerprint,
      operation: request.operation,
      owner,
      token_sha256: sha256(token),
    };
    writeAtomic(state, pyRow({ ...lease }) + "\n");
    if (old !== undefined)
      appendAudit(
        audit,
        auditRow("expired-recovered", resource, stamp(nowMs), old, { recovered_by: owner }),
      );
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
  const { dir, resource, ttlSeconds } = turn.request;
  const { state, audit, lock } = turnPaths(dir, resource);
  const status = `check orch.py operator-turn status --resource ${resource}`;
  const got = locked(lock, () => {
    const lease = readLease(state, resource);
    if (lease === undefined)
      return `the supervisor turn ${resource} was broken while the tick ran; ${status}`;
    if (lease.token_sha256 !== turn.lease.token_sha256)
      return `the supervisor turn ${resource} is now held by ${shown(lease.owner, 80)}; ${status}`;
    const drift = fingerprint !== null && fingerprint !== lease.fingerprint;
    if (outcome !== "ok" || drift) {
      const extra = { outcome, drift, released_fingerprint: fingerprint };
      const start = auditRow("acquire", resource, lease.acquired_at, lease, {
        ttl_seconds: ttlSeconds,
      });
      appendAudit(audit, start + auditRow("release", resource, stamp(nowMs), lease, extra));
    }
    fs.unlinkSync(state);
    return undefined;
  });
  return got === "busy" ? `could not release the supervisor turn ${resource}; ${status}` : got;
}
