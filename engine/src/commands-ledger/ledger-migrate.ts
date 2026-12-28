// Alias migration for `ledger-check --migrate`, matching `_migrate_ledger` and
// `_publish_migration` in orch_ledger_reports.py.
import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { repoAliases, repoKey } from "../commands/landing/identity.ts";
import { requireFreeLock, requirePlainLock } from "../commands/ledger/lock-probe.ts";
import { suffixesOf } from "../commands/ledger/reader.ts";
import {
  createStagedSegment,
  hasOddArchive,
  LEDGER_LOCK,
  removeStagedSegment,
  replaceStagedSegment,
  syncDirectory,
} from "../commands/ledger/store.ts";

export { hasOddArchive, LEDGER_LOCK };
import { holdLockDb } from "../commands/shared/lock-db.ts";
import { strip as pyStrip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";

const ARCHIVE = pythonRegex(String.raw`^\.archive-[0-9]{16}\Z`);
const SHELL_SAFE = pythonRegex(String.raw`^[A-Za-z0-9_./:@%+=,-]+\Z`);
const BARE_CR = pythonRegex(String.raw`\r(?!\n)`);
const NON_ASCII = pythonRegex(String.raw`[\u007f-\uffff]`, "g");
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const DEFAULT_OPTIMISTIC_ATTEMPTS = 2;

type SegmentStamp = readonly [
  dev: bigint,
  ino: bigint,
  size: bigint,
  mtimeNs: bigint,
  ctimeNs: bigint,
];
type SegmentRevision = readonly (readonly [path: string, stamp: SegmentStamp | undefined])[];

export type MigrateHooks = {
  /** Called right before `renameSync` (after locking and before the final revision re-check). */
  beforeRename?: (targets: readonly string[]) => void;
  /** Called right after revision check and before replacing a segment (for deterministic R4-1 tests). */
  beforeSegmentReplace?: (target: string) => void;
  /** Called right after each segment rename completes (for deterministic F1 conflict tests). */
  afterRename?: (target: string) => void;
  /** Overrides atomic segment replacement (for deterministic durability/error testing). */
  replaceSegment?: (tmp: string, target: string) => void;
  /** Overrides directory `fsync` (for deterministic durability error testing). */
  syncDirectory?: (dir: string) => void;
  /** Overrides lock acquisition (for deterministic cleanup testing on lock failure). */
  withLocks?: <T>(paths: readonly [string, string], work: () => T) => T;
  optimisticAttempts?: number;
};

export type MigrateResult =
  | { readonly ok: true; readonly migrated: number }
  | { readonly ok: false; readonly lines: readonly string[] };

class MigrationConflict extends Error {
  constructor() {
    super("ledger changed during alias migration");
  }
}

class MigrationDirectoryError extends Error {
  constructor(message: string) {
    super(message);
  }
}

/** Verifies the ledger folder is readable, writable, and searchable before any SQLite lock probe. */
function requireWritableDir(dir: string): void {
  try {
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch {
    deferNow("ledger directory is not writable");
  }
}

/** Checks odd archives and rollups (including `.rollup` / `.rollup-<seq>` with no active file). */
function requirePlainStreamLayout(streamPath: string): string[] {
  const suffixes = suffixesOf(streamPath);
  if (suffixes.some((suffix) => suffix.startsWith(".rollup"))) deferNow("rolled-up ledger segment");
  if (suffixes.some((suffix) => suffix.startsWith(".archive-") && !ARCHIVE.test(suffix)))
    deferNow("segment name needs Python");
  return suffixes
    .filter((suffix) => ARCHIVE.test(suffix))
    .sort()
    .map((suffix) => streamPath + suffix);
}

function readRegularUtf8(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile()) deferNow("ledger segment is not a regular file");
  const bytes = readFileSync(path);
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    return deferNow("ledger contains invalid UTF-8");
  }
}

/** Splits lines keeping their exact `\r\n` or `\n` endings and validates strict JSON on each. */
function splitValidatedLines(text: string): string[] {
  if (text === "") return [];
  if (BARE_CR.test(text)) deferNow("ledger contains bare CR");
  if (!text.endsWith("\n")) deferNow("ledger has incomplete trailing line");
  const lines: string[] = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    const line = text.slice(start, nl + 1);
    const body = line.endsWith("\r\n") ? line.slice(0, -2) : line.slice(0, -1);
    if (pyStrip(body) !== "") {
      try {
        JSON.parse(body);
      } catch {
        // Match Python: a leading UTF-8 BOM makes the first line non-JSON and leaves it untouched.
        if (!(start === 0 && body.startsWith("\ufeff"))) deferNow("ledger row needs Python");
      }
    }
    lines.push(line);
    start = nl + 1;
  }
  return lines;
}

/** Checks layout, encoding, line endings, strict JSON, and existing lock files before locking. */
function preflightMigrate(real: string): {
  paths: readonly [string, string];
  segments: string[];
} {
  requireWritableDir(dirname(real));
  const usage = `${real}.usage.jsonl`;
  if (suffixesOf(real).includes(".order")) deferNow("ordered ledger needs Python");
  const mainArchives = requirePlainStreamLayout(real);
  const usageArchives = requirePlainStreamLayout(usage);
  const mainSegments = [...mainArchives, real].filter(
    (p) => lstatSync(p, { throwIfNoEntry: false }) !== undefined,
  );
  const usageSegments = [...usageArchives, usage].filter(
    (p) => lstatSync(p, { throwIfNoEntry: false }) !== undefined,
  );
  const segments = [...mainSegments, ...usageSegments];
  for (const seg of segments) splitValidatedLines(readRegularUtf8(seg));
  for (const lock of [`${real}${LEDGER_LOCK}`, `${usage}${LEDGER_LOCK}`]) {
    if (lstatSync(lock, { throwIfNoEntry: false }) !== undefined) {
      requirePlainLock(lock);
      requireFreeLock(lock);
    }
  }
  return { paths: [real, usage], segments };
}

function skipWs(text: string, start: number): number {
  let at = start;
  while (at < text.length) {
    const ch = text.charCodeAt(at);
    if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0d && ch !== 0x0a) break;
    at++;
  }
  return at;
}

function skipString(text: string, start: number): number {
  let pos = start + 1;
  while (pos < text.length) {
    const ch = text.charCodeAt(pos);
    if (ch === 0x5c) {
      pos += 2;
      continue;
    }
    if (ch === 0x22) return pos + 1;
    pos++;
  }
  return deferNow("unterminated JSON string");
}

function skipValue(text: string, start: number): number {
  const first = text.charCodeAt(start);
  if (first === 0x22) return skipString(text, start);
  if (first === 0x7b || first === 0x5b) {
    let depth = 1;
    let pos = start + 1;
    while (pos < text.length && depth > 0) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x22) {
        pos = skipString(text, pos);
        continue;
      }
      if (ch === 0x7b || ch === 0x5b) depth++;
      else if (ch === 0x7d || ch === 0x5d) depth--;
      pos++;
    }
    return pos;
  }
  let pos = start;
  while (pos < text.length) {
    const ch = text.charCodeAt(pos);
    if (
      ch === 0x2c ||
      ch === 0x7d ||
      ch === 0x5d ||
      ch === 0x20 ||
      ch === 0x09 ||
      ch === 0x0d ||
      ch === 0x0a
    )
      break;
    pos++;
  }
  return pos;
}

/** Finds the `[start, end)` span of the last top-level `"repo"` member's value token. */
function findLastRepoValueSpan(body: string): readonly [number, number] | undefined {
  let pos = skipWs(body, 0);
  if (body.charCodeAt(pos) !== 0x7b) return undefined;
  pos = skipWs(body, pos + 1);
  let last: readonly [number, number] | undefined;
  while (pos < body.length && body.charCodeAt(pos) !== 0x7d) {
    if (body.charCodeAt(pos) !== 0x22) return undefined;
    const keyEnd = skipString(body, pos);
    const key = JSON.parse(body.slice(pos, keyEnd)) as string;
    pos = skipWs(body, keyEnd);
    if (body.charCodeAt(pos) !== 0x3a) return undefined;
    const valStart = skipWs(body, pos + 1);
    const valEnd = skipValue(body, valStart);
    if (key === "repo") last = [valStart, valEnd];
    pos = skipWs(body, valEnd);
    if (body.charCodeAt(pos) === 0x2c) pos = skipWs(body, pos + 1);
  }
  return last;
}

function jsonAsciiString(value: string): string {
  return JSON.stringify(value).replaceAll(
    NON_ASCII,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

/**
 * Token-level `"repo"` rewriter matching `orch_ledger_reports.py:42`:
 * - Only rewrites when `aliases.get(repoKey(raw))` yields a target different from `raw` (R3-3).
 * - Preserves non-safe integers (e.g. `9007199254740993`) and exact key order (e.g. `"9"` before `"1"`) (R3-2).
 */
function rewriteRepoLine(
  line: string,
  aliases: ReadonlyMap<string, string>,
): { line: string; changed: boolean; repo: string | undefined; event: unknown } {
  const ending = line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : "";
  const body = ending === "" ? line : line.slice(0, -ending.length);
  if (pyStrip(body) === "") return { line, changed: false, repo: undefined, event: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { line, changed: false, repo: undefined, event: undefined };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return { line, changed: false, repo: undefined, event: undefined };
  const row = parsed as Record<string, unknown>;
  const { event, repo: raw } = row;
  if (typeof raw !== "string") return { line, changed: false, repo: undefined, event };
  const name = aliases.get(repoKey(raw));
  if (name === undefined || name === "" || name === raw)
    return { line, changed: false, repo: raw, event };
  const span = findLastRepoValueSpan(body);
  if (span === undefined) return { line, changed: false, repo: raw, event };
  return {
    line: body.slice(0, span[0]) + jsonAsciiString(name) + body.slice(span[1]) + ending,
    changed: true,
    repo: name,
    event,
  };
}

function segmentStamp(path: string): SegmentStamp | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (!stat.isFile()) throw new Error("expected a regular ledger segment");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
}

function revisionOf(paths: readonly [string, string]): SegmentRevision {
  const out: (readonly [string, SegmentStamp | undefined])[] = [];
  for (const stream of paths) {
    const archives = requirePlainStreamLayout(stream);
    for (const name of [...archives, stream]) out.push([name, segmentStamp(name)]);
  }
  return out;
}

function sameStamp(a: SegmentStamp | undefined, b: SegmentStamp | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  for (let j = 0; j < 5; j++) if (a[j] !== b[j]) return false;
  return true;
}

function sameRevision(a: SegmentRevision, b: SegmentRevision): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined || left[0] !== right[0]) return false;
    if (!sameStamp(left[1], right[1])) return false;
  }
  return true;
}

function matchesRevision(
  current: SegmentRevision,
  expected: ReadonlyMap<string, SegmentStamp | undefined>,
): boolean {
  if (current.length !== expected.size) return false;
  for (const [path, stamp] of current) {
    if (!expected.has(path) || !sameStamp(stamp, expected.get(path))) return false;
  }
  return true;
}

type Staged = { changed: number; tmp: string | undefined; target: string; size: number };

function stageSegment(
  path: string,
  aliases: ReadonlyMap<string, string>,
  rotateAt = 0,
  isValidRepo?: (repo: string, event?: unknown) => boolean,
): Staged {
  const lines = splitValidatedLines(readRegularUtf8(path));
  let changed = 0;
  const output: string[] = [];
  for (const line of lines) {
    const rewritten = rewriteRepoLine(line, aliases);
    if (rotateAt > 0 && rewritten.changed && hasNonAscii(rewritten.line))
      throw new MigrationConflict();
    if (
      isValidRepo !== undefined &&
      rewritten.repo !== undefined &&
      !isValidRepo(rewritten.repo, rewritten.event)
    )
      throw new MigrationConflict();
    if (rewritten.changed) changed++;
    output.push(rewritten.line);
  }
  const buf = Buffer.from(output.join(""), "utf8");
  if (changed === 0) return { changed: 0, tmp: undefined, target: path, size: buf.byteLength };
  const tmp = createStagedSegment(dirname(path), buf);
  return { changed, tmp, target: path, size: buf.byteLength };
}

function cleanupStaged(staged: readonly Staged[]): void {
  for (const item of staged) {
    if (item.tmp !== undefined) {
      removeStagedSegment(item.tmp);
      item.tmp = undefined;
    }
  }
}

/** Publishes staged segments, re-checking revisions before every rename, and runs the dir fsync barrier. */
function publishMigration(
  paths: readonly [string, string],
  staged: readonly Staged[],
  hooks: MigrateHooks,
  initialRevision: SegmentRevision,
): number {
  const total = staged.reduce((sum, item) => sum + item.changed, 0);
  let migrated = 0;
  const syncDir = hooks.syncDirectory ?? syncDirectory;
  const replaceSegment = hooks.replaceSegment ?? replaceStagedSegment;
  const expected = new Map<string, SegmentStamp | undefined>(
    initialRevision.map(([path, stamp]) => [path, stamp]),
  );
  let primaryError: Error | undefined;
  try {
    for (const item of staged) {
      if (item.changed > 0 && item.tmp !== undefined) {
        if (!matchesRevision(revisionOf(paths), expected)) throw new MigrationConflict();
        hooks.beforeSegmentReplace?.(item.target);
        if (!sameStamp(segmentStamp(item.target), expected.get(item.target)))
          throw new MigrationConflict();
        replaceSegment(item.tmp, item.target);
        item.tmp = undefined;
        migrated += item.changed;
        expected.set(item.target, segmentStamp(item.target));
        hooks.afterRename?.(item.target);
      }
    }
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  } finally {
    cleanupStaged(staged);
    if (migrated > 0 || (staged.length > 0 && total === 0)) {
      try {
        syncDir(dirname(paths[0]));
      } catch (error) {
        const message = (error as Error).message;
        const state =
          migrated > 0 ? `migration applied to ${migrated} of ${total} row(s)` : "no rows changed";
        primaryError = new MigrationDirectoryError(`${state}, durability unconfirmed: ${message}`);
      }
    }
  }
  if (primaryError !== undefined) throw primaryError;
  return migrated;
}

function withBothLocks<T>(paths: readonly [string, string], work: () => T): T {
  const mainLock = holdLockDb(`${paths[0]}${LEDGER_LOCK}`);
  try {
    const usageLock = holdLockDb(`${paths[1]}${LEDGER_LOCK}`);
    try {
      return work();
    } finally {
      try {
        usageLock.release();
      } catch {
        // closing the connection dropped the lock
      }
    }
  } finally {
    try {
      mainLock.release();
    } catch {
      // closing the connection dropped the lock
    }
  }
}

function migrationErrorLines(error: unknown, retryCommand: string): readonly string[] {
  if (error instanceof MigrationConflict) {
    return [
      "ledger: ledger changed during alias migration",
      `error: 1 problem(s); action: stop external ledger edits and rerun ${retryCommand}`,
    ];
  }
  if (error instanceof MigrationDirectoryError) {
    return [
      `ledger: ${error.message}`,
      `error: 1 problem(s); action: restore directory access and rerun ${retryCommand}`,
    ];
  }
  const errno = error as NodeJS.ErrnoException;
  const reason = errno.message || "ledger I/O failed";
  return [
    `ledger: ${reason}`,
    `error: 1 problem(s); action: resolve the ledger I/O error and rerun ${retryCommand}`,
  ];
}

function safeRepoAliases(assets: Parameters<typeof repoAliases>[0]): ReadonlyMap<string, string> {
  try {
    return repoAliases(assets);
  } catch {
    return deferNow("repo aliases need Python");
  }
}

function quoteShell(value: string): string {
  return SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", "'\"'\"'")}'`;
}

export function migrateRetryCommand(repoArg: string, nowArg: string, real: string): string {
  const parts = ["orch.py", "ledger-check", "--migrate", "--ledger", quoteShell(real)];
  if (repoArg !== "") parts.push("--repo", quoteShell(repoArg));
  if (nowArg !== "") parts.push("--now", quoteShell(nowArg));
  return parts.join(" ");
}

/** Preflights directory writability and stream layouts before any SQLite lock probe (R1). */
export function preflightMigrateContext(
  real: string,
  assets: Parameters<typeof repoAliases>[0],
): ReadonlyMap<string, string> {
  requireWritableDir(dirname(real));
  requirePlainStreamLayout(real);
  requirePlainStreamLayout(`${real}.usage.jsonl`);
  return safeRepoAliases(assets);
}

/** Computes the byte length `path` would have after rewriting aliases. */
export function projectedActiveSize(
  path: string,
  aliases: ReadonlyMap<string, string>,
  rotateAt = 0,
): number {
  if (rotateAt <= 0) {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return 0;
    const lines = splitValidatedLines(readRegularUtf8(path));
    let size = 0;
    for (const line of lines)
      size += Buffer.byteLength(rewriteRepoLine(line, aliases).line, "utf8");
    return size;
  }
  let activeSize = 0;
  for (const stream of [path, `${path}.usage.jsonl`]) {
    const archives = requirePlainStreamLayout(stream);
    for (const seg of [...archives, stream]) {
      if (lstatSync(seg, { throwIfNoEntry: false }) === undefined) continue;
      const lines = splitValidatedLines(readRegularUtf8(seg));
      for (const line of lines) {
        const rewritten = rewriteRepoLine(line, aliases);
        if (rewritten.changed && hasNonAscii(rewritten.line))
          deferNow("non-ASCII rewritten row needs Python");
        if (seg === path) activeSize += Buffer.byteLength(rewritten.line, "utf8");
      }
    }
  }
  return activeSize;
}

/**
 * Migrates aliased `repo` fields across main and usage segments matching `_migrate_ledger`.
 * Re-checks segment revisions under both locks right before each `renameSync` (F1, R3-1, R4-1).
 */
export function migrateLedger(
  real: string,
  aliases: ReadonlyMap<string, string>,
  retryCommand: string,
  hooks: MigrateHooks = {},
  rotateAt = 0,
  isValidRepo?: (repo: string, event?: unknown) => boolean,
): MigrateResult {
  if (aliases.size === 0) return { ok: true, migrated: 0 };
  const { paths } = preflightMigrate(real);
  const attempts = hooks.optimisticAttempts ?? DEFAULT_OPTIMISTIC_ATTEMPTS;
  const acquireLocks = hooks.withLocks ?? withBothLocks;
  try {
    for (let attempt = 0; attempt <= attempts; attempt++) {
      const locked = attempt === attempts;
      const runAttempt = (): number | undefined => {
        const revision = revisionOf(paths);
        const staged: Staged[] = [];
        try {
          try {
            for (const [name, stamp] of revision) {
              if (stamp !== undefined)
                staged.push(stageSegment(name, aliases, rotateAt, isValidRepo));
            }
          } catch (error) {
            if (
              (error as NodeJS.ErrnoException).code === "ENOENT" &&
              !sameRevision(revisionOf(paths), revision)
            ) {
              if (locked) throw new MigrationConflict();
              return undefined;
            }
            throw error;
          }
          const finalize = (): number | undefined => {
            hooks.beforeRename?.(staged.filter((s) => s.changed > 0).map((s) => s.target));
            if (!sameRevision(revisionOf(paths), revision)) {
              if (locked) throw new MigrationConflict();
              return undefined;
            }
            // Re-check actual staged active size under both locks right before publishing (F3b).
            if (rotateAt > 0) {
              const active = staged.find((s) => s.target === real);
              if (active !== undefined && active.size >= rotateAt) throw new MigrationConflict();
            }
            return publishMigration(paths, staged, hooks, revision);
          };
          return locked ? finalize() : acquireLocks(paths, finalize);
        } finally {
          cleanupStaged(staged);
        }
      };
      const result = locked ? acquireLocks(paths, runAttempt) : runAttempt();
      if (result !== undefined) return { ok: true, migrated: result };
    }
    throw new MigrationConflict();
  } catch (error) {
    if (error instanceof MigrationConflict || error instanceof MigrationDirectoryError)
      return { ok: false, lines: migrationErrorLines(error, retryCommand) };
    if ((error as NodeJS.ErrnoException).code !== undefined)
      return { ok: false, lines: migrationErrorLines(error, retryCommand) };
    throw error;
  }
}
