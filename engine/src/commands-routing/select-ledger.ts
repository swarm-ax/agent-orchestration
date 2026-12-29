import { closeSync, lstatSync } from "node:fs";

import {
  ARCHIVE,
  archivesOf,
  linesOf,
  openSegment,
  streamLedgerLines,
  suffixesOf,
  type ReadFailure,
} from "../commands/ledger/reader.ts";
import type { ReadJournal } from "../commands/review/entry-e1.ts";
import {
  legacyRef,
  loadArchiveSummaries,
  persistArchiveSummaries,
  withArchiveMemo,
  type LedgerSummarySpec,
  type PendingArchiveWrite,
} from "../host/ledger-cache.ts";
import { parseEntryLine, RETAINED, retention, type Row } from "../host/ledger.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export { withArchiveMemo };
export type { PendingArchiveWrite, Row };

/**
 * `_PARSED_EVENT_BYTES` in `orch_selection_history.py`, plus the `instance-hold` rows the instance
 * cap scan reads to release a slot. Usage and gate rows are not among them.
 */
const EVENTS: readonly string[] = [
  "ReviewFindingAdjudicated",
  "capacity",
  "select",
  "review-round",
  "review-cap",
  "escalate",
  "complete",
  "friction",
  "failure",
  "stalled-tick",
  "select-receipt",
  "dispatch-check",
  "revert",
  "quota-sample",
  "implementation",
  "identity-correction",
  "self-review",
  "select-floor",
  "instance-hold",
  "merge-review-chain",
  "dispatch",
  "dispatch-hold",
  "dispatch-exempt",
  "scope",
  "plan",
];
const KEPT = new Set<unknown>(EVENTS);
/** The skill's other events but usage and gate: no ranking reads them, a hold's identity does. */
const UNRANKED: readonly string[] = [
  "filing",
  "report",
  "retro",
  "retro-upstream",
  "board-nudge",
  "capacity-success",
  "handback-receipt",
  "ReviewRoundRecorded",
];
const ASIDE = new Set<unknown>(UNRANKED);
const SUMMARY_SPEC: LedgerSummarySpec = {
  strict: true,
  keptEvents: EVENTS,
  legacyRefs: true,
  unrankedEvents: UNRANKED,
};
const failDefer = (_kind: ReadFailure, reason: string): never => deferNow(reason);

export type LoadedLedger = {
  rows: readonly Row[];
  unranked: readonly Row[];
  pending: readonly PendingArchiveWrite[];
  pendingDefer?: string | undefined;
};

function* fdLines(fd: number, path: string, seen = { pos: 0 }) {
  for (const line of linesOf(fd, path, { fail: failDefer }, seen)) yield line.text;
}

function* archiveLines(archives: readonly string[]) {
  const seen = { pos: 0 };
  for (const path of archives) {
    const segment = openSegment(path, failDefer) ?? deferNow("missing archive");
    try {
      yield* fdLines(segment.fd, path, seen);
    } finally {
      closeSync(segment.fd);
    }
  }
}

function readRows(
  archives: readonly string[],
  active: Iterable<string>,
  direct: boolean,
  env: RoutingEnv["env"],
): Omit<LoadedLedger, "pendingDefer"> {
  const batch = loadArchiveSummaries(direct ? [] : archives, SUMMARY_SPEC, env, {
    stopOnInvalid: true,
    maxRetainedChars: RETAINED,
  });
  if (batch.retained_exceeded) deferNow("ledger keeps too much in memory");
  if (batch.strict_invalid) deferNow("ledger row needs Python");
  const hold = retention();
  hold(batch.retained_chars);
  const { rows, unranked } = batch;
  const keeps = (event: unknown): boolean => event !== "usage" && event !== "gate";
  const consume = (lines: Iterable<string>) => {
    for (const text of lines) {
      const row = parseEntryLine(text, true, direct ? undefined : keeps);
      if (row === undefined) continue;
      const event = row["event"];
      if (!KEPT.has(event) && !ASIDE.has(event) && !legacyRef(row)) continue;
      hold(text.length);
      (KEPT.has(event) ? rows : unranked).push(row);
    }
  };
  if (direct) consume(archiveLines(archives));
  consume(active);
  return { rows, unranked, pending: batch.pending };
}

export function loadSelectLedger(
  ledger: string,
  env: RoutingEnv["env"],
  journal: ReadJournal,
  afterRead?: () => void,
  queryOnly = false,
): LoadedLedger {
  if (queryOnly && env.AO_LEDGER_CACHE !== "0" && lstatSync(ledger, { throwIfNoEntry: false }))
    deferNow("selection cache update");
  const direct = env["PYTHONINTMAXSTRDIGITS"] !== undefined;
  let pendingDefer: string | undefined;
  const defer = (reason: string) => {
    pendingDefer ??= reason;
    journal.deferWrites();
  };
  const loaded = journal.scanLedger(ledger, (scan) => {
    if (queryOnly && env.AO_LEDGER_CACHE !== "0" && scan.archives.length)
      deferNow("selection cache update");
    const result = readRows(
      scan.archives,
      streamLedgerLines(scan.readActiveChunks(), failDefer, () =>
        defer("the ledger lacks a final newline"),
      ),
      direct,
      env,
    );
    afterRead?.();
    return result;
  });
  return pendingDefer === undefined ? loaded : { ...loaded, pendingDefer };
}

const SELECTIONS = new Set<unknown>(["select", "select-receipt", "dispatch-check"]);

/** `_append_ledger`'s run ID check, for the writers' lock and any layout: usage rows hold no selection. */
export function selectionRecorded(real: string, run: string): boolean {
  const archives = suffixesOf(real).filter((suffix) => ARCHIVE.test(suffix));
  for (const path of [...archives.map((suffix) => real + suffix), real]) {
    const segment = openSegment(path, failDefer);
    if (segment === undefined) continue;
    try {
      for (const text of fdLines(segment.fd, path)) {
        const row = text.includes(run) ? parseEntryLine(text, true) : undefined;
        if (row !== undefined && SELECTIONS.has(row["event"]) && row["run_id"] === run) return true;
      }
    } finally {
      closeSync(segment.fd);
    }
  }
  return false;
}

export function saveArchiveCache(
  pending: readonly PendingArchiveWrite[],
  env: RoutingEnv["env"],
): void {
  if (pending.length === 0) return;
  try {
    persistArchiveSummaries(pending, env);
  } catch {
    // Cache write failures must never change output or exit code.
  }
}

export function requireQueryOnly(journal: ReadJournal, file: string, env: RoutingEnv): void {
  if (
    env.env.AO_LEDGER_CACHE !== "0" &&
    (lstatSync(file, { throwIfNoEntry: false }) !== undefined || archivesOf(file).length > 0)
  )
    deferNow("selection cache update");
  if (journal.readFile(file + ".gates.json").kind !== "absent")
    deferNow("query requires a gate update");
}
