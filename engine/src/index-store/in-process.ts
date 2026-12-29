import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { ScannerRequired } from "../projection/fold.ts";
import { sqliteCode } from "../projection/sqlite.ts";
import { readRegularFile, chmodSync, lstatSync } from "../regular-file.ts";
import { candidates } from "./candidates.ts";
import { canonical, revision, type Manifest, type Stats } from "./cursor.ts";
import {
  SnapshotChanged,
  build,
  database,
  needsBuild,
  update,
  type Session,
} from "./generation.ts";
import {
  checkCacheDir,
  checkLockFile,
  isFreshGenerationReadOnly,
  isPrivateFile,
  isThenable,
  resolveBootId,
  type Boot,
} from "./in-process-guards.ts";
import { busy, deadline, locked, streams, type Deadline, type Settings } from "./locks.ts";

const DEFAULT_SETTINGS: Settings = { timeout: 5000, min: 50, max: 500 };

function isGenerationId(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const code = value.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

export type InProcessDeferReason =
  | "missing"
  | "empty"
  | "stale"
  | "busy"
  | "rebuild"
  | "boot_mismatch"
  | "boot_unavailable"
  | "unsafe_cache"
  | "source_changed"
  | "scanner_required"
  | "io_error";

export type InProcessOptions = {
  ledger: string;
  cacheDir: string;
  files: Manifest;
  settings?: Settings;
  boot?: Boot | null;
  phase?: (name: string) => void;
};

export type InProcessMeta = {
  generation: string;
  revision: string;
  boot: Boot;
  dbPath: string;
};

export type InProcessOk<T> = { status: "ok"; meta: InProcessMeta; value: T };

export type InProcessDefer = {
  status: "defer";
  reason: InProcessDeferReason;
  busy: boolean;
  code: number;
  detail: string;
};

export type InProcessResult<T> = InProcessOk<T> | InProcessDefer;

class InProcessError extends Error {
  readonly reason: InProcessDeferReason;
  constructor(reason: InProcessDeferReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

function resolveBoot(override: Boot | null | undefined): Boot {
  const identity = resolveBootId(override);
  if (!identity) throw new InProcessError("boot_unavailable", "Boot identity unavailable");
  return identity;
}

function requireSafeCacheDir(cacheDir: string): void {
  const err = checkCacheDir(cacheDir);
  if (err) throw new InProcessError(err.reason, err.message);
}

function requireSafeLockFile(lockPath: string): void {
  const msg = checkLockFile(lockPath);
  if (msg !== null) throw new InProcessError("unsafe_cache", msg);
}

function assertSyncResult<T>(value: T): T {
  if (isThenable(value)) {
    if (value instanceof Promise) value.catch(() => {});
    throw new InProcessError("io_error", "Async callback is not supported");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readPointer(cacheDir: string): { generation: string; boot: Boot } {
  const ptrPath = join(cacheDir, "current");
  const stat = lstatSync(ptrPath, { throwIfNoEntry: false });
  if (!stat) throw new InProcessError("missing", "Projection pointer missing");
  if (!isPrivateFile(stat) || stat.size > 1024)
    throw new InProcessError("unsafe_cache", "Unsafe projection pointer");
  if (stat.size === 0) throw new InProcessError("empty", "Projection pointer empty");
  let raw: unknown;
  try {
    raw = JSON.parse(readRegularFile(ptrPath, "utf8"));
  } catch {
    throw new InProcessError("rebuild", "Invalid projection pointer JSON");
  }
  if (
    !isRecord(raw) ||
    raw.schema !== 1 ||
    !isGenerationId(raw.generation) ||
    !isRecord(raw.boot) ||
    typeof raw.boot.kind !== "string" ||
    typeof raw.boot.value !== "string" ||
    raw.boot.kind.length === 0 ||
    raw.boot.value.length === 0
  )
    throw new InProcessError("rebuild", "Invalid projection pointer schema");
  return { generation: raw.generation, boot: { kind: raw.boot.kind, value: raw.boot.value } };
}

function requireDatabaseFile(dbPath: string): void {
  const stat = lstatSync(dbPath, { throwIfNoEntry: false });
  if (!stat) throw new InProcessError("missing", "Projection database missing");
  if (!isPrivateFile(stat)) throw new InProcessError("unsafe_cache", "Unsafe projection database");
  if (stat.size === 0) throw new InProcessError("empty", "Projection database empty");
}

function makeSession(
  options: InProcessOptions,
  generation: string,
  identity: Boot,
  limit: Deadline,
): Session {
  return {
    ledger: options.ledger,
    path: join(options.cacheDir, `${generation}.sqlite`),
    generation,
    boot: identity,
    limit,
    phase: options.phase ?? (() => {}),
  };
}

function sessionMeta(session: Session, files: Manifest): InProcessMeta {
  return {
    generation: session.generation,
    revision: revision(files),
    boot: session.boot,
    dbPath: session.path,
  };
}

function toDefer(error: unknown): InProcessDefer {
  const code = sqliteCode(error) ?? 0;
  const isBusy = busy(error) || (error instanceof Error && error.message === "Index timeout");
  const detail = String(error).slice(0, 180);
  if (error instanceof InProcessError)
    return { status: "defer", reason: error.reason, busy: false, code, detail };
  if (isBusy) return { status: "defer", reason: "busy", busy: true, code, detail };
  if (error instanceof SnapshotChanged)
    return { status: "defer", reason: "source_changed", busy: false, code, detail };
  if (error instanceof ScannerRequired)
    return { status: "defer", reason: "scanner_required", busy: false, code, detail };
  if (needsBuild(error)) return { status: "defer", reason: "rebuild", busy: false, code, detail };
  if (isRecord(error) && error.code === "ENOENT")
    return { status: "defer", reason: "missing", busy: false, code, detail };
  if (error instanceof Error && error.message === "Unsafe cache entry")
    return { status: "defer", reason: "unsafe_cache", busy: false, code, detail };
  return { status: "defer", reason: "io_error", busy: false, code, detail };
}

function resolveExisting(
  options: InProcessOptions,
  identity: Boot,
  limit: Deadline,
): { session: Session; files: Manifest } {
  const pointer = readPointer(options.cacheDir);
  if (pointer.boot.kind !== identity.kind || pointer.boot.value !== identity.value)
    throw new InProcessError("boot_mismatch", "Projection boot identity mismatch");
  const session = makeSession(options, pointer.generation, identity, limit);
  requireDatabaseFile(session.path);
  return { session, files: canonical(options.files) };
}

function checkFresh(db: DatabaseSync, session: Session, files: Manifest): void {
  const meta = db.prepare("SELECT * FROM meta WHERE singleton=1").get();
  if (!meta) throw new InProcessError("empty", "Projection metadata missing");
  if (
    meta.schema !== 1 ||
    meta.ledger !== session.ledger ||
    meta.generation !== session.generation ||
    meta.boot_kind !== session.boot.kind ||
    meta.boot_value !== session.boot.value ||
    meta.revision !== revision(files)
  )
    throw new InProcessError("stale", "Projection metadata is stale");
}

/** Opens the current generation synchronously under the stream locks. Async callbacks are rejected at runtime before closing SQLite. */
export function openInProcessProjection<T>(
  options: InProcessOptions,
  operation: (db: DatabaseSync, session: Session) => T extends PromiseLike<unknown> ? never : T,
  requireFresh = false,
): InProcessResult<T> {
  try {
    const identity = resolveBoot(options.boot);
    requireSafeCacheDir(options.cacheDir);
    requireSafeLockFile(`${options.ledger}.lock.sqlite`);
    requireSafeLockFile(`${options.ledger}.usage.lock.sqlite`);
    const limit = deadline(options.settings ?? DEFAULT_SETTINGS);
    return streams(options.ledger, limit, () => {
      options.phase?.("locked");
      requireSafeCacheDir(options.cacheDir);
      const { session, files } = resolveExisting(options, identity, limit);
      if (requireFresh && !isFreshGenerationReadOnly(options.cacheDir, options.ledger, files))
        throw new InProcessError("stale", "Projection metadata is stale");
      const value = database(session, false, (db) => assertSyncResult(operation(db, session)));
      return { status: "ok", meta: sessionMeta(session, files), value };
    });
  } catch (error) {
    return toDefer(error);
  }
}

export function refreshInProcessProjection(options: InProcessOptions): InProcessResult<Stats> {
  return openInProcessProjection(options, (db, session) =>
    update(db, session, canonical(options.files), "prepare"),
  );
}

type ProjectionQueryValue = {
  generation: string;
  revision: string;
  scanned: number;
  bytes: number;
  total: number;
} & Record<string, unknown>;

export function queryInProcessProjection(
  options: InProcessOptions & { refresh?: boolean },
  query: unknown,
): InProcessResult<ProjectionQueryValue> {
  return openInProcessProjection<ProjectionQueryValue>(
    options,
    (db, session) => {
      const files = canonical(options.files);
      const rev = revision(files);
      let stats: Stats = { rows: 0, bytes: 0, total: 0 };
      if (options.refresh === false) {
        checkFresh(db, session, files);
      } else {
        stats = update(db, session, files, "prepare");
      }
      const result = candidates(db, session.ledger, files, query);
      return {
        generation: session.generation,
        revision: rev,
        scanned: stats.rows,
        bytes: stats.bytes,
        total: stats.total,
        ...result,
      };
    },
    options.refresh === false,
  );
}

export function buildInProcessGeneration(
  options: InProcessOptions & { generation: string },
): InProcessResult<InProcessMeta> {
  try {
    if (!isGenerationId(options.generation))
      throw new InProcessError("rebuild", "Invalid generation id");
    const identity = resolveBoot(options.boot);
    requireSafeCacheDir(options.cacheDir);
    requireSafeLockFile(`${options.ledger}.rebuild.lock.sqlite`);
    const limit = deadline(options.settings ?? DEFAULT_SETTINGS);
    const files = canonical(options.files);
    const session = makeSession(options, options.generation, identity, limit);
    locked(
      `${session.ledger}.rebuild.lock.sqlite`,
      session.limit,
      () => {
        build(session, files);
        chmodSync(session.path, 0o600);
      },
      true,
    );
    return { status: "ok", meta: sessionMeta(session, files), value: sessionMeta(session, files) };
  } catch (error) {
    return toDefer(error);
  }
}
