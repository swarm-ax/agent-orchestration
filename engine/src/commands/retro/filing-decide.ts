// What `_retro_file` of orch_retro.py answers, and the one `filing` row it writes, from the ledger.
import { sourceJson } from "../../backlog/source-json.ts";
import { backlogMicros } from "../../backlog/timestamp.ts";
import { deferNow } from "../../commands-retro/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shellQuote } from "../../supervision/text.ts";
import { rowLine } from "../ledger/note.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { dispatchRef, sameClaim, truthy, type Row } from "./ledger.ts";

const SEVERITIES = ["P0", "P1", "P2", "P3"];
const DAY_US = 86_400e6;
const START_TIMEOUT_US = 6 * 3_600e6;
const ROW_IDS = pythonRegex(String.raw`^[0-9]{1,12}(?:,[0-9]{1,12})*\Z`);

export type Ask = {
  repo: string;
  rawRepo: string;
  file: string;
  claim: string | undefined;
  rows: string | undefined;
  severity: string | undefined;
  issue: string | undefined;
  release: boolean;
  closed: readonly string[];
  /** The location flags as given, in the order a retry command repeats them. */
  kept: readonly string[];
  orch: readonly string[];
};
type Numbered = { line: number; row: Row };
type State = {
  marker: Numbered | undefined;
  friction: Numbered[];
  /** The latest `filing` row of each reference, with its source text. */
  filings: Map<string, { row: Row; text: string }>;
};
type Decision = { code: number; line: string; row?: Row };

/** `_friction_line_ids`. */
const lineIds = (raw: string): number[] =>
  ROW_IDS.test(raw) ? [...new Set(raw.split(",").map(Number))].sort((a, b) => a - b) : [];

const action = (code: number, text: string): Decision => ({ code, line: "action: " + text });

const int = (value: unknown): value is number => Number.isSafeInteger(value);

/** `set(row["deferred"] or [])`; a boolean equals a line number only in Python. */
function retained(value: unknown): Set<unknown> {
  if (!truthy(value)) return new Set();
  if (Array.isArray(value)) {
    if (
      value.some((each) => typeof each === "boolean" || (each !== null && typeof each === "object"))
    )
      deferNow("deferred rows need Python");
    return new Set(value);
  }
  if (typeof value !== "string" && typeof value !== "object") deferNow("deferred rows need Python");
  return new Set();
}

/** The parts of `_retro_state` and `_retro_events` that filing reads. */
export function readState(ledger: string, repo: string): State {
  const events = ["retro", "friction", "filing"];
  const state: State = { marker: undefined, friction: [], filings: new Map() };
  let atStart = 0;
  for (const { pos, text } of ledgerLines(ledger, { events, stable: true })) {
    const row = sourceJson(text);
    if (row === null || row.repo !== repo) continue;
    if (row.event === "retro" && row.phase === "start") {
      state.marker = { line: pos + 1, row };
      atStart = state.friction.length;
    } else if (row.event === "retro" && sameClaim(state.marker?.row, row)) {
      const kept = retained(row.deferred);
      state.friction = state.marker
        ? [
            ...state.friction.slice(0, atStart).filter(({ line }) => kept.has(line)),
            ...state.friction.slice(atStart),
          ]
        : [];
      state.marker = undefined;
    } else if (row.event === "friction" && !truthy(row.signature)) {
      state.friction.push({ line: pos + 1, row });
    } else if (row.event === "filing" && typeof row.ref === "string") {
      state.filings.set(row.ref, { row, text });
    }
  }
  return state;
}

/** `_retro_linked_rows` plus the friction rows that already name an issue. */
function occupied(state: State, closed: ReadonlySet<string>, now: number): Set<number> {
  const lines = new Set<number>();
  for (const { row } of state.filings.values()) {
    if (truthy(row.released)) continue;
    const issue = row.issue;
    if (truthy(issue)) {
      if (typeof issue !== "string") deferNow("an issue that is not text");
      if (closed.has(issue)) continue;
    } else {
      const when = backlogMicros(row.ts);
      if (when === null || when <= now - DAY_US || when > now) continue;
    }
    const rows = truthy(row.rows) ? row.rows : [];
    if (!Array.isArray(rows) || !rows.every(int)) deferNow("filing rows need Python");
    for (const line of rows) lines.add(line);
  }
  for (const { line, row } of state.friction) if (truthy(row.issue)) lines.add(line);
  return lines;
}

/** A rewritten row keeps its bytes only when this writer spells the old one the same way. */
function rewritten(found: { row: Row; text: string }, changes: Row): Row {
  if (rowLine(found.row).trimEnd() !== found.text.trimEnd())
    deferNow("filing row needs Python json");
  const { idempotency_key: _, ...kept } = found.row;
  return { ...kept, ...changes };
}

function sameRows(rows: readonly number[], prior: unknown): boolean {
  if (!Array.isArray(prior)) return false;
  if (!prior.every(int)) deferNow("filing rows need Python");
  return prior.length === rows.length && rows.every((line, at) => line === prior[at]);
}

function retry(ask: Ask, suggested: string): string {
  const closed = ask.closed.flatMap((issue) => ["--closed-issue", issue]);
  const command = [...ask.orch, "retro-check", "--repo", ask.rawRepo, "--file", ask.file];
  command.push("--claim", ask.claim ?? "", "--rows", ask.rows ?? "", "--severity", suggested);
  return [...command, ...closed, ...ask.kept].map(shellQuote).join(" ");
}

function live(state: State, ask: Ask, now: number): boolean {
  const started = backlogMicros(state.marker?.row.ts);
  return (
    ask.claim !== undefined &&
    started !== null &&
    now - started < START_TIMEOUT_US &&
    state.marker?.row.claim === ask.claim
  );
}

function reserve(state: State, ask: Ask, ref: string, ts: string, now: number): Decision {
  const rows = lineIds(ask.rows ?? "");
  if (rows.length === 0)
    return action(1, "pass --rows with the comma-separated ledger line numbers for this group");
  const taken = occupied(state, new Set(ask.closed.map(dispatchRef)), now);
  if (rows.some((line) => taken.has(line)))
    return action(
      1,
      "choose unclaimed friction rows (one or more requested rows are already linked or reserved)",
    );
  const cutoff = state.marker?.line ?? 0;
  const usable = state.friction.filter(({ line }) => line < cutoff);
  if (!rows.every((line) => usable.some((each) => each.line === line)))
    return action(1, "use only friction rows from this claim's cutoff");
  if (ask.severity === undefined) {
    const found = state.friction
      .filter(({ line }) => rows.includes(line))
      .map(({ row }) => row.severity);
    const suggested = SEVERITIES.find((severity) => found.includes(severity)) ?? "P3";
    return action(1, `hold ${ref}; confirm the priority and rerun ${retry(ask, suggested)}`);
  }
  return {
    ...action(
      0,
      `file ${ref}, then record the issue with --file ${ref} --claim <claim> --issue <ref>`,
    ),
    row: {
      event: "filing",
      repo: ask.repo,
      ref,
      ts,
      rows,
      claim: ask.claim,
      severity: ask.severity,
    },
  };
}

type Found = { row: Row; text: string };

function release(found: Found | undefined, ref: string, ts: string): Decision {
  if (!found || truthy(found.row.issue))
    return action(1, "release a reservation only after confirming it has no filed issue");
  const line = `ok: released reservation for ${ref}`;
  if (truthy(found.row.released)) return { code: 0, line };
  return { code: 0, line, row: rewritten(found, { ts, released: true }) };
}

function link(found: Found | undefined, ref: string, given: string): Decision {
  const issue = dispatchRef(given);
  if (!found || (truthy(found.row.issue) && found.row.issue !== issue))
    return action(1, "reserve this group first and link its actual issue");
  const line = `ok: linked ${ref} to ${issue}`;
  if (truthy(found.row.issue)) return { code: 0, line };
  return { code: 0, line, row: rewritten(found, { issue }) };
}

/** A group that was released, belongs to another claim or names other rows takes a new ID. */
function moved(prior: Row, ask: Ask): boolean {
  return (
    truthy(prior.released) ||
    (ask.issue === undefined && prior.claim !== ask.claim) ||
    (ask.rows !== undefined && !sameRows(lineIds(ask.rows), prior.rows))
  );
}

function standing(prior: Row, ref: string): Decision {
  if (!truthy(prior.issue))
    return action(
      0,
      `reconcile the reservation for ${ref}; locate any existing issue before filing`,
    );
  if (typeof prior.issue !== "string") deferNow("an issue that is not text");
  return { code: 0, line: `ok: ${ref} is already linked to ${prior.issue}` };
}

export function decide(state: State, ask: Ask, ts: string, now: number): Decision {
  if (!live(state, ask, now))
    return action(1, "start a fresh retro and pass its active --claim before filing");
  const ref = dispatchRef(ask.file);
  const found = state.filings.get(ref);
  if (ask.release) return release(found, ref, ts);
  if (found && moved(found.row, ask))
    return action(1, "use a new --file group ID for these friction rows");
  if (ask.issue !== undefined) return link(found, ref, ask.issue);
  return found ? standing(found.row, ref) : reserve(state, ask, ref, ts, now);
}
