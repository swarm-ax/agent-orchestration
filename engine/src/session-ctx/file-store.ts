import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { openRegularFile } from "../regular-file.ts";
import {
  assertAbsolutePosixPath,
  assertNonEmptyText,
  assertSafeTimestampMs,
  isContextExpired,
  SessionContextError,
  validateSessionContext,
  type SessionContext,
} from "./context.ts";
import { canonicalJson } from "./schema.ts";

const MAX_CONTEXT_BYTES = 256 * 1024;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const PRIVATE_MASK = 0o077;
const STALE_LOCK_MS = 30_000;
const MAX_LOCK_BYTES = 64;

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = error.code;
  return typeof code === "string" ? code : undefined;
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

function assertPrivateDirectory(dir: string, create: boolean): boolean {
  const safeDir = assertAbsolutePosixPath(dir, "contextDir");
  const existing = lstatOrNull(safeDir);
  if (existing === null) {
    if (!create) return false;
    mkdirSync(safeDir, { recursive: true, mode: DIR_MODE });
    chmodSync(safeDir, DIR_MODE);
    return true;
  }
  if (existing.isSymbolicLink())
    throw new SessionContextError(`Context directory must not be a symlink: ${safeDir}`);
  if (!existing.isDirectory())
    throw new SessionContextError(`Context path is not a directory: ${safeDir}`);
  if ((existing.mode & PRIVATE_MASK) !== 0)
    throw new SessionContextError(`Context directory permissions must be 0700: ${safeDir}`);
  return true;
}

export function contextFilePath(dir: string, sessionId: string): string {
  const safeDir = assertAbsolutePosixPath(dir, "contextDir");
  const safeSession = assertNonEmptyText(sessionId, "sessionId");
  const digest = createHash("sha256").update(safeSession, "utf8").digest("hex");
  return join(safeDir, `${digest}.json`);
}

function assertRegularTarget(target: string): boolean {
  const stat = lstatOrNull(target);
  if (stat === null) return false;
  if (stat.isSymbolicLink())
    throw new SessionContextError(`Context file must not be a symlink: ${target}`);
  if (!stat.isFile())
    throw new SessionContextError(`Context target must be a regular file: ${target}`);
  return true;
}

function readContextFile(target: string): SessionContext {
  const fd = openRegularFile(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile())
      throw new SessionContextError(`Context target must be a regular file: ${target}`);
    if ((stat.mode & PRIVATE_MASK) !== 0)
      throw new SessionContextError(`Context file permissions must be 0600: ${target}`);
    if (stat.size > MAX_CONTEXT_BYTES)
      throw new SessionContextError(`Context file exceeds ${MAX_CONTEXT_BYTES} bytes: ${target}`);
    const raw = readFileSync(fd, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return validateSessionContext(parsed);
  } catch (error) {
    if (error instanceof SessionContextError) throw error;
    throw new SessionContextError(`Invalid context file ${target}: ${String(error)}`);
  } finally {
    closeSync(fd);
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
  }
}

function parseLockPid(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 10) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 48 || code > 57) return null;
  }
  const pid = Number(trimmed);
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff ? pid : null;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) !== "ESRCH";
  }
}

type LockHandle = { readonly path: string; readonly dev: bigint; readonly ino: bigint };

function lstatIdentity(path: string): LockHandle | null {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return { path, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

function sameIdentity(left: LockHandle, right: LockHandle): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function releaseLock(lock: LockHandle): void {
  const current = lstatIdentity(lock.path);
  if (current !== null && sameIdentity(current, lock)) unlinkQuietly(lock.path);
}

function inspectStaleLock(lockPath: string): LockHandle | null {
  const seen = lstatIdentity(lockPath);
  if (seen === null) return null;
  let fd: number | undefined;
  try {
    fd = openRegularFile(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const fstat = fstatSync(fd, { bigint: true });
    if (!fstat.isFile() || fstat.dev !== seen.dev || fstat.ino !== seen.ino) return null;
    if (fstat.size <= BigInt(MAX_LOCK_BYTES)) {
      const pid = parseLockPid(readFileSync(fd, "utf8"));
      if (pid !== null) return isProcessAlive(pid) ? null : seen;
    }
    return Date.now() - Number(fstat.mtimeMs) > STALE_LOCK_MS ? seen : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function openLockExclusive(lockPath: string): LockHandle | null {
  let fd: number | undefined;
  let created: LockHandle | undefined;
  try {
    fd = openSync(
      lockPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      FILE_MODE,
    );
    const stat = fstatSync(fd, { bigint: true });
    created = { path: lockPath, dev: stat.dev, ino: stat.ino };
    writeFileSync(fd, `${process.pid}\n`, "utf8");
    closeSync(fd);
    fd = undefined;
    return created;
  } catch (error) {
    if (fd !== undefined) {
      closeSync(fd);
      if (created !== undefined) releaseLock(created);
    }
    if (errnoCode(error) === "EEXIST") return null;
    throw error;
  }
}

/** A pid lock at `<target>.lock`; one whose pid is gone, or without a pid older than 30 s, is reclaimed. */
export function tryAcquireLock(target: string): LockHandle | null {
  const lockPath = `${target}.lock`;
  const acquired = openLockExclusive(lockPath);
  if (acquired !== null) return acquired;
  const stale = inspectStaleLock(lockPath);
  if (stale === null) return null;
  const reclaim = openLockExclusive(`${lockPath}.reclaim`);
  if (reclaim === null) return null;
  try {
    const current = inspectStaleLock(lockPath);
    if (current === null || !sameIdentity(current, stale)) return null;
    unlinkQuietly(lockPath);
  } finally {
    releaseLock(reclaim);
  }
  return openLockExclusive(lockPath);
}

function withSessionLock<T>(target: string, fn: () => T): T {
  const lock = tryAcquireLock(target);
  if (lock === null)
    throw new SessionContextError(`Context file is locked by another operation: ${target}`);
  try {
    return fn();
  } finally {
    releaseLock(lock);
  }
}

export function bindContext(dir: string, context: SessionContext): string {
  const normalized = validateSessionContext(context);
  assertPrivateDirectory(dir, true);
  const target = contextFilePath(dir, normalized.sessionId);
  return withSessionLock(target, () => {
    assertRegularTarget(target);
    const payload = Buffer.from(canonicalJson(normalized) + "\n", "utf8");
    if (payload.byteLength > MAX_CONTEXT_BYTES)
      throw new SessionContextError(`Serialized context exceeds ${MAX_CONTEXT_BYTES} bytes`);
    const tmpName = `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
    const tmpPath = join(dir, tmpName);
    let fd: number | undefined;
    let renamed = false;
    try {
      fd = openSync(
        tmpPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        FILE_MODE,
      );
      writeFileSync(fd, payload);
      fchmodSync(fd, FILE_MODE);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      assertRegularTarget(target);
      renameSync(tmpPath, target);
      renamed = true;
      return target;
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (!renamed) unlinkQuietly(tmpPath);
    }
  });
}

export function loadContext(dir: string, sessionId: string, nowMs: number): SessionContext | null {
  const safeNow = assertSafeTimestampMs(nowMs, "nowMs");
  if (!assertPrivateDirectory(dir, false)) return null;
  const target = contextFilePath(dir, sessionId);
  if (!assertRegularTarget(target)) return null;
  const context = readContextFile(target);
  if (context.sessionId !== assertNonEmptyText(sessionId, "sessionId"))
    throw new SessionContextError(`Context file sessionId mismatch for ${target}`);
  if (isContextExpired(context, safeNow)) return null;
  return context;
}

export function clearContext(dir: string, sessionId: string): boolean {
  if (!assertPrivateDirectory(dir, false)) return false;
  const target = contextFilePath(dir, sessionId);
  if (!assertRegularTarget(target)) return false;
  return withSessionLock(target, () => {
    if (!assertRegularTarget(target)) return false;
    try {
      unlinkSync(target);
      return true;
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return false;
      throw error;
    }
  });
}

function pruneSingleEntry(entryPath: string, safeNow: number): boolean {
  const lock = tryAcquireLock(entryPath);
  if (lock === null) return false;
  try {
    const stat = lstatOrNull(entryPath);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) return false;
    let context: SessionContext;
    try {
      context = readContextFile(entryPath);
    } catch {
      return false;
    }
    if (!isContextExpired(context, safeNow)) return false;
    unlinkQuietly(entryPath);
    return true;
  } finally {
    releaseLock(lock);
  }
}

export function pruneExpiredContexts(dir: string, nowMs: number): number {
  const safeNow = assertSafeTimestampMs(nowMs, "nowMs");
  if (!assertPrivateDirectory(dir, false)) return 0;
  let pruned = 0;
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    const entryPath = join(dir, name);
    const stat = lstatOrNull(entryPath);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) continue;
    if (pruneSingleEntry(entryPath, safeNow)) pruned++;
  }
  return pruned;
}
