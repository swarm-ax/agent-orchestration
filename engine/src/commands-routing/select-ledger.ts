import { closeSync } from "node:fs";
import { join } from "node:path";

import { linesOf, openSegment, type ReadFailure } from "../commands/ledger/reader.ts";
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
};

function* archiveLines(archives: readonly string[]) {
  const seen = { pos: 0 };
  for (const path of archives) {
    const segment = openSegment(path, failDefer) ?? deferNow("missing archive");
    try {
      for (const line of linesOf(segment.fd, path, { fail: failDefer }, seen)) yield line.text;
    } finally {
      closeSync(segment.fd);
    }
  }
}

function* activeLines(scan: LedgerScan) {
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
  if (rest !== "") deferNow("the ledger lacks a final newline");
}

export function loadSelectLedger(
  folder: string,
  env: RoutingEnv["env"],
  journal: ReadJournal,
  afterRead?: () => void,
): LoadedLedger {
  const ledger = join(folder, "ledger.jsonl");
  return journal.scanLedger(ledger, (scan) => {
    const direct = env["PYTHONINTMAXSTRDIGITS"] !== undefined;
    const batch = loadArchiveSummaries(direct ? [] : scan.archives, SUMMARY_SPEC, env, {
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
    if (direct) consume(archiveLines(scan.archives));
    consume(activeLines(scan));
    afterRead?.();
    return { rows, unranked, pending: batch.pending };
  });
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
