// `_retro_state`, `_retro_events`, `_retro_linked_rows` and the exempt dispatches of the plain
// report, over the rows it already read.
import { backlogMicros } from "../../backlog/timestamp.ts";
import type { Cutoff } from "../ledger/audit.ts";
import { deferNow } from "../shared/result.ts";
import { active, snapshot } from "./dispatch-decide.ts";
import { checkDeferred, get, sameClaim, truthy, type Row } from "./ledger.ts";
import { timeOf } from "./start-state.ts";

const DISPATCH_EVENTS = ["dispatch", "dispatch-exempt", "dispatch-hold"];
const DAY_MS = 86_400_000;

type Entry = readonly [number, Row];

export type RetroState = {
  marker: Entry | undefined;
  since: string | undefined;
  /** The friction rows of this repository that no live filing holds, by ledger line. */
  rows: Entry[];
  cutoff: Cutoff;
  /** This repository's dispatch and filing rows. */
  events: Row[];
};

/** A line number as Python compares it: `True` equals line 1. A list or a dict raises there. */
function lineNumber(value: unknown): unknown {
  if (value !== null && typeof value === "object") deferNow("friction line numbers need Python");
  return typeof value === "boolean" ? Number(value) : value;
}

/** `set(row["deferred"] or [])`: the friction lines a closing row keeps. */
function retained(row: Row): ReadonlySet<unknown> {
  const value = get(row, "deferred");
  if (!truthy(value)) return new Set();
  checkDeferred(row);
  return new Set(Array.isArray(value) ? value.map(lineNumber) : []);
}

/** `_retro_linked_rows`: the friction lines the latest filing of each reference holds. */
function occupied(events: readonly Row[], now: number): ReadonlySet<unknown> {
  const filings = new Map<string, Row>();
  for (const row of events) if (row.event === "filing") filings.set(String(row.ref), row);
  const lines = new Set<unknown>();
  for (const row of Array.from(filings.values())) {
    if (truthy(row.released)) continue;
    // A list or an object is unhashable in Python's closed-issue lookup.
    if (truthy(row.issue) && typeof row.issue === "object") deferNow("an issue that is not text");
    const when = timeOf(row.ts as string | undefined);
    const holds =
      truthy(row.issue) || (when !== undefined && now - DAY_MS < when.ms && when.ms <= now);
    if (!holds || !truthy(row.rows)) continue;
    if (!Array.isArray(row.rows)) deferNow("friction line numbers need Python");
    for (const line of row.rows as unknown[]) lines.add(lineNumber(line));
  }
  return lines;
}

/** The cutoff a closing row sets: its own line, and threads seen after its stamp. */
function cutoffAt(line: number, closing: Row): Cutoff {
  const finished = timeOf(closing.ts as string | undefined);
  const recent = (stamp: unknown): boolean => {
    const seen = timeOf(stamp as string | undefined);
    return seen !== undefined && finished !== undefined && seen.ms > finished.ms;
  };
  return { row: line, recent };
}

export function retroState(
  entries: readonly Entry[],
  repo: string,
  now: number,
  claimed: boolean,
): RetroState {
  let marker: Entry | undefined;
  let since: string | undefined;
  let cutoff: Cutoff = {};
  let rows: Entry[] = [];
  let atStart = 0;
  const events: Row[] = [];
  for (const entry of entries) {
    const [pos, row] = entry;
    const event = get(row, "event");
    const own = get(row, "repo") === repo;
    if (event === "retro" && own) {
      if (row.phase === "start") {
        marker = [pos + 1, row];
        atStart = rows.length;
      } else if (sameClaim(marker?.[1], row)) {
        const stamp = [marker?.[1].ts, row.ts].find(truthy) ?? "?";
        if (typeof stamp !== "string") deferNow("a retro stamp that is not text");
        since = stamp;
        cutoff = cutoffAt(pos, row);
        const kept = retained(row);
        rows = marker
          ? [...rows.slice(0, atStart).filter(([line]) => kept.has(line)), ...rows.slice(atStart)]
          : [];
        marker = undefined;
      }
    } else if (event === "friction" && own) rows.push([pos + 1, row]);
    else if (
      own &&
      typeof row.ref === "string" &&
      (event === "filing" || DISPATCH_EVENTS.includes(event as string))
    )
      events.push(row);
  }
  const taken = occupied(events, now);
  // Under a claim, only rows before the open retro's start count.
  const before = (line: number): boolean => !claimed || !marker || line < marker[0];
  const free = rows.filter(([line]) => !taken.has(line) && before(line));
  return { marker, since, cutoff, events, rows: free };
}

/** `_report_retro_progress`: the items dispatched outside the daily cap in the last day. */
export function exemptCount(events: readonly Row[], now: number): number {
  const latest = snapshot(events, now);
  const exempt = new Set<string>();
  for (const row of events) {
    const stamp = backlogMicros(row.ts);
    if (
      row.event === "dispatch-exempt" &&
      !Object.hasOwn(row, "reservation_state") &&
      stamp !== null &&
      stamp <= now * 1000 &&
      now * 1000 - stamp < DAY_MS * 1000
    )
      exempt.add(String(row.ref));
  }
  latest.forEach((row) => {
    if (
      row.event === "dispatch-exempt" &&
      row.reservation_state === "confirmed" &&
      active(row, now)
    )
      exempt.add(String(row.ref));
  });
  return exempt.size;
}
