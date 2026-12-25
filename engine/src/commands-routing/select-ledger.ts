// Ledger reading and archive-summary cache persistence for reviewer `select`.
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
import {
  loadArchiveSummaries,
  persistArchiveSummaries,
  type LedgerSummarySpec,
  type PendingArchiveWrite,
} from "../host/ledger-cache.ts";
import { entriesOf, parseEntryLine, RETAINED, retention, type Row } from "../host/ledger.ts";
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

function ledgerRowsDirect(folder: string, env: RoutingEnv["env"]): LoadedLedger {
  const hold = retention();
  const [rows, unranked]: [Row[], Row[]] = [[], []];
  // Every line is parsed: one Python cannot read holds the call.
  // Under another integer limit Python may refuse a row `JSON.parse` takes: read every row whole.
  const keeps =
    env["PYTHONINTMAXSTRDIGITS"] === undefined
      ? (event: unknown): boolean => KEPT.has(event) || ASIDE.has(event)
      : undefined;
  for (const [, row, chars] of entriesOf(folder, undefined, true, keeps)) {
    const event = row["event"];
    if (!KEPT.has(event) && !ASIDE.has(event)) continue;
    hold(chars);
    (KEPT.has(event) ? rows : unranked).push(row);
  }
  return { rows, unranked, pending: [] };
}

export function loadSelectLedger(
  folder: string,
  env: RoutingEnv["env"],
  afterRead?: () => void,
): LoadedLedger {
  if (env["PYTHONINTMAXSTRDIGITS"] !== undefined) return ledgerRowsDirect(folder, env);
  const real = located(join(folder, "ledger.jsonl"), failDefer);
  if (real === undefined) return { rows: [], unranked: [], pending: [] };
  const active = openSegment(real, failDefer);
  try {
    const listed = archivesOf(real, failDefer);
    const current = (): boolean => {
      const now = named(real, failDefer);
      return now?.ino === active?.stat.ino && now?.dev === active?.stat.dev;
    };
    if (!current()) deferNow("ledger rotated while reading");
    const batch = loadArchiveSummaries(listed, SUMMARY_SPEC, env, {
      stopOnInvalid: true,
      maxRetainedChars: RETAINED,
    });
    if (batch.retained_exceeded) deferNow("ledger keeps too much in memory");
    if (batch.strict_invalid) deferNow("ledger row needs Python");
    const hold = retention();
    hold(batch.retained_chars);
    const { rows, unranked } = batch;
    const keeps = (event: unknown): boolean => KEPT.has(event) || ASIDE.has(event);
    if (active !== undefined) {
      const seen = { pos: batch.line_count };
      for (const { text } of linesOf(active.fd, real, { fail: failDefer }, seen)) {
        const row = parseEntryLine(text, true, keeps);
        if (row === undefined) continue;
        const event = row["event"];
        if (!KEPT.has(event) && !ASIDE.has(event)) continue;
        hold(text.length);
        (KEPT.has(event) ? rows : unranked).push(row);
      }
    }
    afterRead?.();
    const after = archivesOf(real, failDefer);
    if (!current() || after.join("\n") !== listed.join("\n"))
      deferNow("ledger rotated while reading");
    return { rows, unranked, pending: batch.pending };
  } finally {
    if (active !== undefined) closeSync(active.fd);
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
