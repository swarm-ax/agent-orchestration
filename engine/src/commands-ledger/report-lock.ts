/**
 * Lock and ledger helpers for `orch.py report`.
 *
 * `report` serializes duplicate detection and appends through `withLedgerLock`
 * (`<ledger>.write.lock.sqlite`). A lightweight existence/writable/no-symlink preflight still runs
 * on `<ledger>.reports.lock` until PR 5b removes that compatibility lock file.
 */
import { closeSync, constants, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { namedLedger } from "../commands/ledger/log-assets.ts";
import { ledgerLines, openSegment, suffixesOf } from "../commands/ledger/reader.ts";
import {
  AppendFailed,
  LEDGER_LOCK,
  appendLocked,
  appendPreflight,
  ledgerPath,
  prepareHostId,
  readExistingHostIdValue,
} from "../commands/ledger/store.ts";
import { deferOnUnsafeLock } from "../commands/shared/lock-db.ts";
import { deferNow, finish, handled } from "../commands/shared/result.ts";
import { parseEntryLine } from "../host/ledger.ts";
import { markAtomicWrite } from "../slice-router/wrote.ts";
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
      if (depth > 50) deferNow("deeply nested rollup index needs Python");
      digitRun = 0;
    } else if (ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      digitRun = 0;
    } else if (ch >= "0" && ch <= "9") {
      digitRun += 1;
      if (digitRun > 15) deferNow("large integer in rollup index needs Python");
    } else {
      digitRun = 0;
      if (ascii.startsWith("NaN", i) || ascii.startsWith("Infinity", i))
        deferNow("non-standard JSON constant in rollup index needs Python");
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
    deferNow("the ledger is not UTF-8");
  }
  for (let at = text.indexOf("\r"); at >= 0; at = text.indexOf("\r", at + 2)) {
    if (text[at + 1] !== "\n") deferNow("ledger has carriage returns");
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
  if (typeof record.version === "boolean") deferNow("rollup index version needs Python");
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

function isReportMatch(line: string, repo: string, event: string): boolean {
  const row = parseEntryLine(line, true);
  return row?.event === "report" && row.repo === repo && row.ref === event;
}

/**
 * Whether a `report` row for this repository and event is already there. `notes` are the lines
 * already due, which a ledger that cannot be read still prints.
 */
export function recordedReport(
  ledger: string,
  repo: string,
  event: string,
  notes: readonly string[] = [],
): boolean {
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
      if (kind === "defer") deferNow(message);
      throw new LedgerReadError(message);
    };
    for (const file of [...segments, ledger]) {
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (info?.isSymbolicLink() === true) deferNow("symlink ledger segment needs Python");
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
    if (error instanceof LedgerReadError) finish(handled(1, [...notes, RESTORE_LEDGER]));
    throw error;
  }
}

/** A report lock may have the historical umask, unlike its SQLite writer lock. */
function reportsLockExists(lock: string): boolean {
  try {
    return deferOnUnsafeLock(lock, "writable-file");
  } catch {
    return refuseUnsafeReportLock();
  }
}

function refuseUnsafeReportLock(): never {
  return finish(handled(1, ["error: the report lock is unsafe or not writable", RESTORE_LEDGER]));
}

function ensureReportsLock(lock: string): void {
  let fd = -1;
  try {
    markAtomicWrite(lock, () => {
      fd = openSync(lock, LOCK_CREATE, 0o666);
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST" && reportsLockExists(lock)) return;
    refuseUnsafeReportLock();
  }
  closeSync(fd);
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
  /** The `--now` stamp; without it the row takes the wall clock. */
  ts?: string;
};

/** A row on the wall clock is stamped only in UTC, which needs no zone rules. */
function requireUtcClock(zone: string | undefined): void {
  if (zone !== process.env.TZ) deferNow("TZ differs from process TZ");
  if (zone !== undefined && zone !== "" && zone !== "UTC" && zone !== "Etc/UTC")
    deferNow("the time zone needs Python");
}

/**
 * Check `.reports.lock`, suppress duplicates without creating `.write.lock.sqlite`, or scan and
 * append inside `withLedgerLock`. Returns true if the event was already recorded.
 */
export function recordReport(input: ReportWrite): boolean {
  const { ledger, repo, event, kind, silent, rotateAt, caller, skillVersion } = input;
  // A missing host id is only checked here: Python creates it for an append, not for a duplicate.
  const host = prepareHostId(caller);
  const lock = `${ledger}.reports.lock`;
  const missingLock = !reportsLockExists(lock);
  appendPreflight(ledger);
  const guard = (): void => appendPreflight(ledger, rotateAt);
  // Fast path for already-recorded events: avoid creating `.write.lock.sqlite` when Python
  // only reads the ledger and holds `.reports.lock`.
  if (recordedReport(ledger, repo, event)) {
    if (missingLock) ensureReportsLock(lock);
    return true;
  }
  guard();
  if (input.ts === undefined) requireUtcClock(caller.TZ);
  const version = requireReportVersion(skillVersion);
  deferOnUnsafeLock(ledger + LEDGER_LOCK);
  let seen = false;
  try {
    appendLocked(
      ledger,
      true,
      () => {
        // Re-read an existing host-id inside the lock, before the duplicate branch: one removed
        // meanwhile defers instead of being recreated.
        // An absent one is looked at again too: a file that appeared unusable defers before the
        // ledger is opened.
        const currentHost =
          host.value === undefined
            ? prepareHostId(caller).value
            : (caller.AO_HOST_ID ?? "") !== ""
              ? host.value
              : readExistingHostIdValue(caller);
        seen = recordedReport(ledger, repo, event);
        if (missingLock) ensureReportsLock(lock);
        if (seen) return undefined;
        const row = (hostId: string): string =>
          formatReportRow({
            repo,
            event,
            kind,
            silent,
            host: hostId,
            skillVersion: version,
            ...(input.ts === undefined ? {} : { ts: input.ts }),
          });
        return currentHost === undefined ? () => row(host.ensure()) : row(currentHost);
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
