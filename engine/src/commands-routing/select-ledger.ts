import { closeSync } from "node:fs";
import { join } from "node:path";

import {
  archivesOf,
  linesOf,
  located,
  named,
  openSegment,
  type ReadFailure,
} from "../commands/ledger/reader.ts";
import type { LedgerScan, ReadJournal } from "../commands/review/entry-e1.ts";
import {
  loadArchiveSummaries,
  persistArchiveSummaries,
  type LedgerSummarySpec,
  type PendingArchiveWrite,
} from "../host/ledger-cache.ts";
import { parseEntryLine, RETAINED, retention, type Row } from "../host/ledger.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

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

function* activeLines(scan: LedgerScan, onNoFinalNewline: () => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let rest = "";
  for (const chunk of scan.readActiveChunks()) {
    if (chunk.includes(13)) deferNow("ledger has carriage returns");
    const lines = decoder.decode(chunk, { stream: true }).split("\n");
    lines[0] = rest + lines[0];
    rest = lines.pop() ?? "";
    yield* lines;
  }
  rest += decoder.decode();
  if (rest !== "") {
    onNoFinalNewline();
    yield rest;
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
  const keeps = (event: unknown): boolean => KEPT.has(event) || ASIDE.has(event);
  const consume = (lines: Iterable<string>) => {
    for (const text of lines) {
      const row = parseEntryLine(text, true, direct ? undefined : keeps);
      if (row === undefined) continue;
      const event = row["event"];
      if (!keeps(event)) continue;
      hold(text.length);
      (KEPT.has(event) ? rows : unranked).push(row);
    }
  };
  if (direct) consume(archiveLines(archives));
  consume(active);
  return { rows, unranked, pending: batch.pending };
}

function readUnjournaled(
  ledger: string,
  direct: boolean,
  env: RoutingEnv["env"],
  afterRead?: () => void,
): Omit<LoadedLedger, "pendingDefer"> {
  const real = located(ledger, failDefer);
  if (real === undefined) return { rows: [], unranked: [], pending: [] };
  const active = openSegment(real, failDefer);
  try {
    const listed = archivesOf(real, failDefer);
    const current = (): boolean => {
      const now = named(real, failDefer);
      return now?.ino === active?.stat.ino && now?.dev === active?.stat.dev;
    };
    if (!current()) deferNow("ledger rotated while reading");
    const result = readRows(
      listed,
      active === undefined ? [] : fdLines(active.fd, real),
      direct,
      env,
    );
    afterRead?.();
    const after = archivesOf(real, failDefer);
    if (!current() || after.join("\n") !== listed.join("\n"))
      deferNow("ledger rotated while reading");
    return result;
  } finally {
    if (active !== undefined) closeSync(active.fd);
  }
}

export function loadSelectLedger(
  folder: string,
  env: RoutingEnv["env"],
  journal: ReadJournal,
  afterRead?: () => void,
): LoadedLedger {
  const ledger = join(folder, "ledger.jsonl");
  const direct = env["PYTHONINTMAXSTRDIGITS"] !== undefined;
  let pendingDefer: string | undefined;
  try {
    const loaded = journal.scanLedger(ledger, (scan) => {
      const result = readRows(
        scan.archives,
        activeLines(scan, () => {
          pendingDefer = "the ledger lacks a final newline";
          journal.addCheck(() => false);
        }),
        direct,
        env,
      );
      afterRead?.();
      return result;
    });
    return pendingDefer === undefined ? loaded : { ...loaded, pendingDefer };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    if (reason !== "racy large archive needs Python") throw error;
    journal.addCheck(() => false);
    return { ...readUnjournaled(ledger, direct, env, afterRead), pendingDefer: reason };
  }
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
