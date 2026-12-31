// The rows a `retro-check --release` decides on, streamed from the whole rotated ledger.
import { rowLine } from "../../core/json-ascii.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { deferNow } from "../shared/result.ts";
import { get, parseRows, truthy, type Row } from "./ledger.ts";

/** Python's `_retro_events`: the dispatch events and filings, whose rows the snapshot reads. */
const EVENTS = ["dispatch", "dispatch-exempt", "dispatch-hold", "filing"];

/** Whether every number, at any depth, is one both languages spell the same way. */
function integersOnly(value: unknown): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value);
  if (value === null || typeof value !== "object") return true;
  return Object.values(value).every(integersOnly);
}

/** Python compares these as they are; `String()` would make `["reserved"]` a state and `1` a cause. */
const notText = (row: Row, key: string): boolean => {
  const value = get(row, key);
  return truthy(value) && typeof value !== "string";
};

/**
 * The rows of `repo`, the only ones kept. `inexact` marks those only Python may rewrite: bytes this
 * writer would not repeat, or a number that is no safe integer.
 */
export function releaseRows(
  ledger: string,
  repo: string,
  stable = false,
): { rows: Row[]; inexact: Set<Row> } {
  const rows: Row[] = [];
  const inexact = new Set<Row>();
  for (const { text } of ledgerLines(ledger, { follow: !stable, stable, events: EVENTS })) {
    for (const row of parseRows(text)) {
      const event = get(row, "event");
      if (typeof event !== "string" || !EVENTS.includes(event)) continue;
      if (get(row, "repo") !== repo || typeof get(row, "ref") !== "string") continue;
      if (notText(row, "reservation_state")) deferNow("reservation state needs Python");
      if (notText(row, "signature")) deferNow("a signature that is not text");
      rows.push(row);
      if (
        Object.hasOwn(row, "__proto__") ||
        !integersOnly(row) ||
        rowLine(row).trimEnd() !== text.trimEnd()
      )
        inexact.add(row);
    }
  }
  return { rows, inexact };
}
