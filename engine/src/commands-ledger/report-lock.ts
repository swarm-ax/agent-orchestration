/**
 * Lock and ledger helpers for `orch.py report`.
 *
 * `report` serializes duplicate detection and appends through `withLedgerLock`
 * (`<ledger>.write.lock.sqlite`). A lightweight existence/writable/no-symlink preflight still runs
 * on `<ledger>.reports.lock` until PR 5b removes that compatibility lock file.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { namedLedger } from "../commands/ledger/log-assets.ts";
import { ledgerLines, openSegment, suffixesOf } from "../commands/ledger/reader.ts";
import {
  AppendFailed,
  appendLocked,
  appendPreflight,
  ledgerPath,
  LEDGER_LOCK,
  prepareHostId,
  readExistingHostIdValue,
} from "../commands/ledger/store.ts";
import { deferOnUnsafeLock } from "../commands/shared/lock-db.ts";
import { parseEntryLine } from "../host/ledger.ts";
import { markAtomicWrite } from "../slice-router/wrote.ts";
import { defer as deferFeature, finish, rejectInput, handled } from "./report-refusal.ts";
import { formatReportRow, requireReportVersion } from "./report-row.ts";

const LOCK_OPEN =
  constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const LOCK_CREATE = LOCK_OPEN | constants.O_CREAT | constants.O_EXCL;
const RESTORE_LEDGER = "action: restore ledger access to record this reporting event";
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class LedgerReadError extends Error {}

function checkRollupIndexSafety(ascii: string): void {
  let inString = false;
  let escaped = false;
  let depth = 0;
  let digitRun = 0;
  for (let i = 0; i < ascii.length; i += 1) {
    const ch = ascii[i] ?? "";
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      digitRun = 0;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
      if (depth > 50) deferFeature("deeply nested rollup index needs Python");
      digitRun = 0;
    } else if (ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      digitRun = 0;
    } else if (ch >= "0" && ch <= "9") {
      digitRun += 1;
      if (digitRun > 15) deferFeature("large integer in rollup index needs Python");
    } else {
      digitRun = 0;
      if (ascii.startsWith("NaN", i) || ascii.startsWith("Infinity", i))
        deferFeature("non-standard JSON constant in rollup index needs Python");
    }
  }
}

function readRollupSegment(fd: number): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(fd);
  } catch {
    throw new LedgerReadError("ledger unreadable");
  }
  let text: string;
  try {
    text = UTF8_STRICT.decode(bytes);
  } catch {
    rejectInput("the ledger is not UTF-8");
  }
  for (let at = text.indexOf("\r"); at >= 0; at = text.indexOf("\r", at + 2)) {
    if (text[at + 1] !== "\n") deferFeature("ledger has carriage returns");
  }
  return text;
}

function is16Digits(value: string): boolean {
  if (value.length !== 16) return false;
  for (let i = 0; i < 16; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

/** Python puts the default ledger beside the assets file. */
export function reportLedger(given: string, assets: string, cwd: string): string {
  return ledgerPath(namedLedger(given, cwd) ?? join(dirname(assets), "ledger.jsonl"), true);
}

/** Resolve segment list when `.rollup*` files exist, matching Python `_ledger_archives`. */
function rollupSegments(ledger: string): string[] | undefined {
  const dir = dirname(ledger);
  if (lstatSync(dir, { throwIfNoEntry: false }) === undefined) return undefined;
  const suffixes = suffixesOf(ledger);
  if (!suffixes.some((suffix) => suffix.startsWith(".rollup"))) return undefined;
  const archives = suffixes
    .filter((suffix) => suffix.startsWith(".archive-") && is16Digits(suffix.slice(9)))
    .sort()
    .map((suffix) => ledger + suffix);
  let bytes: Buffer;
  try {
    bytes = readFileSync(`${ledger}.rollup`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return archives;
    throw new LedgerReadError("invalid ledger rollup index");
  }
  // Python opens `.rollup` with encoding="ascii".
  for (const byte of bytes) {
    if (byte > 0x7f) throw new LedgerReadError("invalid ledger rollup index");
  }
  const ascii = bytes.toString("ascii");
  checkRollupIndexSafety(ascii);
  let parsed: unknown;
  try {
    parsed = JSON.parse(ascii);
  } catch {
    throw new LedgerReadError("invalid ledger rollup index");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new LedgerReadError("unsupported ledger rollup index");
  const record = parsed as Record<string, unknown>;
  // Python evaluates `True == 1`; defer on non-integer `version` or `sources` value types if exotic.
  if (typeof record.version === "boolean") deferFeature("rollup index version needs Python");
  if (
    record.version !== 1 ||
    typeof record.through !== "string" ||
    !is16Digits(record.through) ||
    record.sources === null ||
    typeof record.sources !== "object" ||
    Array.isArray(record.sources)
  ) {
    throw new LedgerReadError("unsupported ledger rollup index");
  }
  const through = record.through;
  return [`${ledger}.rollup-${through}`, ...archives.filter((p) => p.slice(-16) > through)];
}

function needsRotation(ledger: string, rotateAt: number): boolean {
  if (rotateAt <= 0) return false;
  const info = lstatSync(ledger, { throwIfNoEntry: false });
  return info !== undefined && info.isFile() && info.size >= rotateAt;
}

function isReportMatch(line: string, repo: string, event: string): boolean {
  const row = parseEntryLine(line, true);
  return row?.event === "report" && row.repo === repo && row.ref === event;
}

/** Whether a `report` row for this repository and event is already there. */
function recordedReport(ledger: string, repo: string, event: string): boolean {
  let found = false;
  let segments: string[] | undefined;
  try {
    segments = rollupSegments(ledger);
    if (segments === undefined) {
      // Exhaust the reader even after a match so it can detect a concurrent rotation.
      for (const line of ledgerLines(ledger, { stable: true })) {
        if (isReportMatch(line.text, repo, event)) found = true;
      }
      return found;
    }
    const fail = (kind: string, message: string): never => {
      if (kind === "defer") rejectInput(message);
      throw new LedgerReadError(message);
    };
    for (const file of [...segments, ledger]) {
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (info?.isSymbolicLink() === true) rejectInput("symlink ledger segment needs Python");
      const opened = openSegment(file, fail);
      if (opened === undefined) {
        if (file === ledger) continue;
        throw new LedgerReadError("ledger segment is gone");
      }
      let text: string;
      try {
        // Match Python: decode the whole segment strictly before scanning lines.
        text = readRollupSegment(opened.fd);
      } finally {
        closeSync(opened.fd);
      }
      for (const rawLine of text.split("\n")) {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line === "") continue;
        // Match Python: stop immediately at the first duplicate without opening later segments.
        if (isReportMatch(line, repo, event)) return true;
      }
    }
    return false;
  } catch (error) {
    if (error instanceof LedgerReadError) finish(handled(1, [RESTORE_LEDGER]));
    throw error;
  }
}

/**
 * Preflight `<ledger>.reports.lock` without taking a POSIX `flock`: symlinks, directories,
 * non-regular files and unwritable files are refused before any write. Returns true when absent.
 */
function checkReportsLock(lock: string): boolean {
  const info = lstatSync(lock, { throwIfNoEntry: false });
  if (info === undefined) return true;
  if (!info.isFile()) return rejectInput("the report lock needs Python");
  let fd = -1;
  let plain = false;
  try {
    fd = openSync(lock, LOCK_OPEN);
    plain = fstatSync(fd).isFile();
  } catch {
    // ELOOP, EISDIR, EACCES, EROFS: leave the lock untouched.
  }
  if (fd >= 0) closeSync(fd);
  if (!plain) rejectInput("the report lock needs Python");
  return false;
}

function ensureReportsLock(lock: string): void {
  let fd = -1;
  try {
    markAtomicWrite(lock, () => {
      fd = openSync(lock, LOCK_CREATE, 0o666);
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      checkReportsLock(lock);
      return;
    }
    rejectInput("the report lock needs Python");
  }
  if (fd >= 0) closeSync(fd);
}

export type ReportWrite = {
  ledger: string;
  repo: string;
  event: string;
  kind: string;
  silent: boolean;
  rotateAt: number;
  caller: Readonly<Record<string, string | undefined>>;
  skillVersion: string | undefined;
};

/**
 * Check `.reports.lock`, suppress duplicates without creating `.write.lock.sqlite`, or scan and
 * append inside `withLedgerLock`. Returns true if the event was already recorded.
 */
export function recordReport(input: ReportWrite): boolean {
  const { ledger, repo, event, kind, silent, rotateAt, caller, skillVersion } = input;
  const host = prepareHostId(caller);
  const lock = `${ledger}.reports.lock`;
  const missingLock = checkReportsLock(lock);
  deferOnUnsafeLock(ledger + LEDGER_LOCK);
  appendPreflight(ledger);
  const guard = (): void => {
    if (needsRotation(ledger, rotateAt) && rollupSegments(ledger) !== undefined)
      deferFeature("rotated ledger needs rotation in Python");
  };
  // Fast path for already-recorded events: avoid creating `.write.lock.sqlite` when Python
  // only reads the ledger and holds `.reports.lock`.
  if (recordedReport(ledger, repo, event)) {
    if (missingLock) ensureReportsLock(lock);
    return true;
  }
  guard();
  if (caller.TZ !== process.env.TZ) deferFeature("TZ differs from process TZ");
  if (caller.TZ !== undefined && caller.TZ !== "" && caller.TZ !== "UTC" && caller.TZ !== "Etc/UTC")
    deferFeature("the time zone needs Python");
  const version = requireReportVersion(skillVersion);
  let seen = false;
  try {
    appendLocked(
      ledger,
      true,
      () => {
        // Re-read host-id from disk inside the lock before the duplicate branch; never recreate via flock.
        const currentHost =
          host.value === undefined || (caller.AO_HOST_ID ?? "") !== ""
            ? host.value
            : readExistingHostIdValue(caller);
        seen = recordedReport(ledger, repo, event);
        if (seen) {
          if (missingLock) ensureReportsLock(lock);
          return undefined;
        }
        if (missingLock) ensureReportsLock(lock);
        return () =>
          formatReportRow({
            repo,
            event,
            kind,
            silent,
            host: currentHost ?? host.ensure(),
            skillVersion: version,
          });
      },
      guard,
      rotateAt,
    );
  } catch (error) {
    if (error instanceof AppendFailed) {
      const action = `action: inspect ${ledger} before any rerun`;
      finish(handled(1, [], `error: ${error.message}\n${action}\n`));
    }
    throw error;
  }
  return seen;
}
