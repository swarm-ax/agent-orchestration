// The ledger rows behind the `retro-check` report (`_report_entries` in orch_retro_report.py).
import { deferNow } from "../../commands-retro/types.ts";
import { parseEntryLine, retention } from "../../host/ledger.ts";
import { PyFloat, type PyJson, type PyObject } from "../landing/forge/py-json.ts";
import { REPO_OPTIONAL } from "../ledger/audit.ts";
import { BRACKETS, ledgerLines } from "../ledger/reader.ts";
import { deep, type Entry } from "../review/ledger-read.ts";
import type { Row } from "./ledger.ts";

const EVENTS = ["dispatch", "dispatch-exempt", "dispatch-hold", "filing"];
/** All a running retro or the hand-over to the ranking is decided from. */
export const PROGRESS = [...EVENTS, "retro", "friction", "gate"];
export type Kept = readonly [pos: number, row: Row];

/** Rows the report reads: everything but the telemetry it skips. */
function keeps(event: unknown): boolean {
  if (typeof event === "object" && event !== null) deferNow("ledger row needs Python");
  return typeof event !== "string" || event === "gate" || !REPO_OPTIONAL.includes(event);
}

/** A row as the retro rules read it; `parseJson` marks a float with an object. */
function pyValue(value: unknown): PyJson {
  if (Array.isArray(value)) return value.map(pyValue);
  if (value === null || typeof value !== "object") return value as PyJson;
  const float = (value as Row)["\u0000float"];
  if (typeof float === "number") return new PyFloat(float);
  return new Map(Object.entries(value).map(([key, item]) => [key, pyValue(item)]));
}

/** `_report_entries` from one read, so every part sees the same ledger; `events` narrows it. */
export function readRows(real: string, events?: readonly string[]): Kept[] {
  const rows: Kept[] = [];
  const keep = retention();
  for (const { pos, text } of ledgerLines(real, events ? { events } : {})) {
    if (text.length >= BRACKETS && deep(text)) deferNow("ledger row needs Python");
    const row = parseEntryLine(text, "skipMalformed", keeps);
    if (row === undefined || !keeps(row["event"])) continue;
    keep(text.length);
    rows.push([pos, row]);
  }
  return rows;
}

export const retroRows = (rows: readonly Kept[]): Entry[] =>
  rows
    .filter(([, { event }]) => event === "retro" || event === "friction" || event === "filing")
    .map(([pos, row]) => [pos, pyValue(row) as PyObject]);

/** `_retro_events`: the repository's dispatches and filings. */
export const eventsOf = (rows: readonly Kept[], repo: string): PyObject[] =>
  rows
    .filter(
      ([, { repo: name, event, ref }]) =>
        name === repo && EVENTS.some((own) => own === event) && typeof ref === "string",
    )
    .map(([, row]) => pyValue(row) as PyObject);

/** The friction rows the audit and the state keep: a signed one only counts in its cluster. */
export function unsigned([, row]: Kept): boolean {
  const signature = row["signature"] ?? "";
  if (row["event"] !== "friction" || signature === "") return true;
  return typeof signature === "string" ? false : deferNow("a friction signature needs Python");
}
