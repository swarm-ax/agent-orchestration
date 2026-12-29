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
import { ledgerLines, linesOf, openSegment, suffixesOf } from "../commands/ledger/reader.ts";
import {
  AppendFailed,
  appendLocked,
  appendPreflight,
  ledgerPath,
  readExistingHostIdValue,
} from "../commands/ledger/store.ts";
import { finish } from "../commands/shared/result.ts";
import { parseEntryLine } from "../host/ledger.ts";
import { markWrite } from "../slice-router/wrote.ts";
import { formatReportRow, requireReportVersion } from "./report-row.ts";
import { deferNow, handled } from "./types.ts";

const RESTORE_LEDGER = "action: restore ledger access to record this reporting event";

function is16Digits(value: string): boolean {
  if (value.length !== 16) return false;
  for (let i = 0; i < 16; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

class LedgerReadError extends Error {}

const LOCK_OPEN =
  constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const LOCK_CREATE = LOCK_OPEN | constants.O_CREAT | constants.O_EXCL;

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
  let raw: string;
  try {
    raw = readFileSync(`${ledger}.rollup`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return archives;
    throw new LedgerReadError("invalid ledger rollup index");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LedgerReadError("invalid ledger rollup index");
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).version !== 1 ||
    typeof (parsed as Record<string, unknown>).through !== "string" ||
    !is16Digits((parsed as Record<string, unknown>).through as string) ||
    (parsed as Record<string, unknown>).sources === null ||
    typeof (parsed as Record<string, unknown>).sources !== "object" ||
    Array.isArray((parsed as Record<string, unknown>).sources)
  ) {
    throw new LedgerReadError("unsupported ledger rollup index");
  }
  const through = (parsed as Record<string, unknown>).through as string;
  return [`${ledger}.rollup-${through}`, ...archives.filter((p) => p.slice(-16) > through)];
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
        const row = parseEntryLine(line.text, true);
        if (row?.event === "report" && row.repo === repo && row.ref === event) found = true;
      }
      return found;
    }
    const fail = (_kind: string, message: string): never => {
      throw new LedgerReadError(message);
    };
    const seen = { pos: 0 };
    for (const file of [...segments, ledger]) {
      const opened = openSegment(file, fail);
      if (opened === undefined) {
        if (file === ledger) continue;
        throw new LedgerReadError("ledger segment is gone");
      }
      try {
        for (const line of linesOf(opened.fd, file, {}, seen)) {
          const row = parseEntryLine(line.text, true);
          if (row?.event === "report" && row.repo === repo && row.ref === event) found = true;
        }
      } finally {
        closeSync(opened.fd);
      }
    }
    return found;
  } catch (error) {
    if (error instanceof LedgerReadError) finish(handled(1, [RESTORE_LEDGER]));
    throw error;
  }
}

/**
 * Preflight `<ledger>.reports.lock` without taking a POSIX `flock`: symlinks, directories,
 * non-regular files and unwritable files defer before any write. Returns true when absent.
 */
function checkReportsLock(lock: string): boolean {
  const info = lstatSync(lock, { throwIfNoEntry: false });
  if (info === undefined) return true;
  if (!info.isFile()) return deferNow("the report lock needs Python");
  let fd = -1;
  let plain = false;
  try {
    fd = openSync(lock, LOCK_OPEN);
    plain = fstatSync(fd).isFile();
  } catch {
    // ELOOP, EISDIR, EACCES, EROFS, ...: defer before any write.
  }
  if (fd >= 0) closeSync(fd);
  if (!plain) deferNow("the report lock needs Python");
  return false;
}

function ensureReportsLock(lock: string): void {
  let fd = -1;
  try {
    markWrite(lock);
    fd = openSync(lock, LOCK_CREATE, 0o666);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      checkReportsLock(lock);
      return;
    }
    deferNow("the report lock needs Python");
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
  const host = readExistingHostIdValue(caller);
  const lock = `${ledger}.reports.lock`;
  const missingLock = checkReportsLock(lock);
  appendPreflight(ledger);
  // Fast path for already-recorded events: avoid creating `.write.lock.sqlite` when Python
  // only reads the ledger and holds `.reports.lock`.
  if (recordedReport(ledger, repo, event)) {
    if (missingLock) ensureReportsLock(lock);
    return true;
  }
  if (caller.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
  if (caller.TZ !== undefined && caller.TZ !== "" && caller.TZ !== "UTC" && caller.TZ !== "Etc/UTC")
    deferNow("the time zone needs Python");
  const version = requireReportVersion(skillVersion);
  let seen = false;
  try {
    appendLocked(
      ledger,
      true,
      () => {
        // Re-read host-id from disk inside the lock before the duplicate branch; never recreate via flock.
        const currentHost =
          (caller.AO_HOST_ID ?? "") !== "" ? host : readExistingHostIdValue(caller);
        seen = recordedReport(ledger, repo, event);
        if (seen) {
          if (missingLock) ensureReportsLock(lock);
          return undefined;
        }
        if (missingLock) ensureReportsLock(lock);
        return formatReportRow({
          repo,
          event,
          kind,
          silent,
          host: currentHost,
          skillVersion: version,
        });
      },
      undefined,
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
