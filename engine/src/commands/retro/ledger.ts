import { rowLine } from "../../core/json-ascii.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { deferNow } from "../shared/result.ts";

export type Row = Readonly<Record<string, unknown>>;

const HUGE_INT = pythonRegex(String.raw`[0-9]{4000}`);
const NOT_JSON = pythonRegex(String.raw`NaN|Infinity`);
const ISSUE_NUMBER = pythonRegex(String.raw`^[1-9][0-9]*\Z`);

export const get = (row: Row, key: string): unknown =>
  Object.hasOwn(row, key) ? row[key] : undefined;

/** Python truthiness of a decoded JSON value. */
export function truthy(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value === "object" ? Object.keys(value).length > 0 : Boolean(value);
}

function decode(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return NOT_JSON.test(line) ? deferNow("row needs Python json") : undefined;
  }
}

/** 200 opening brackets or more: counted, since a backtracking pattern is slow on long ledgers. */
function nested(line: string): boolean {
  let count = 0;
  for (const bracket of ["[", "{"])
    for (let at = line.indexOf(bracket); at >= 0; at = line.indexOf(bracket, at + 1))
      if (++count >= 200) return true;
  return false;
}

/** The JSON objects of the ledger in order; Python skips every other line the same way. */
function parseRows(text: string): Row[] {
  if (text.includes("\r")) deferNow("ledger has carriage returns");
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const rows: Row[] = [];
  for (const line of lines) {
    if ((line.length >= 4000 && HUGE_INT.test(line)) || (line.length >= 200 && nested(line)))
      deferNow("row needs Python json");
    const value = decode(line);
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      rows.push(value as Row);
  }
  return rows;
}

// A retro may span rotations. Stream the numbered archives, then the active file, in ledger
// order, so releases supersede archived confirmations and no ledger is too large to read. A
// rotation meanwhile is read again: these callers hold the retro lock, or are about to.
function* rowsOf(ledger: string, events?: readonly string[]): Generator<Row> {
  const request = events === undefined ? { follow: true } : { follow: true, events };
  for (const { text } of ledgerLines(ledger, request)) {
    for (const row of parseRows(text)) {
      if (events === undefined || (typeof row.event === "string" && events.includes(row.event)))
        yield row;
    }
  }
}

/** Every row of every segment with its position among all ledger lines, as Python counts them. */
export function* positionedRows(ledger: string): Generator<readonly [number, Row]> {
  for (const { pos, text } of ledgerLines(ledger, { stable: true })) {
    for (const row of parseRows(text)) yield [pos, row];
  }
}

export function reportRows(ledger: string, events: readonly string[]): Row[] {
  const rows: Row[] = [];
  for (const row of rowsOf(ledger, events)) rows.push(row);
  return rows;
}

const RESERVING = ["dispatch", "dispatch-exempt", "dispatch-hold"];

/** Whether every number, at any depth, is one both languages spell the same way. */
function integersOnly(value: unknown): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value);
  if (value === null || typeof value !== "object") return true;
  return Object.values(value).every(integersOnly);
}

/**
 * The reservation rows of `repo`, the only ones a release reads. `inexact` marks those only Python
 * may rewrite: bytes this writer would not repeat, or a number that is no safe integer.
 */
export function releaseRows(ledger: string, repo: string): { rows: Row[]; inexact: Set<Row> } {
  const rows: Row[] = [];
  const inexact = new Set<Row>();
  for (const { text } of ledgerLines(ledger, { follow: true, events: RESERVING })) {
    for (const row of parseRows(text)) {
      if (typeof row.event !== "string" || !RESERVING.includes(row.event)) continue;
      if (get(row, "repo") !== repo || typeof get(row, "ref") !== "string") continue;
      rows.push(row);
      if (!integersOnly(row) || rowLine(row).trimEnd() !== text.trimEnd()) inexact.add(row);
    }
  }
  return { rows, inexact };
}

/** Every row, one at a time. */
export const allRows = (ledger: string): Generator<Row> => rowsOf(ledger);

// Python joins dispatches and releases on _clean_ref, including path basenames.
export function dispatchRef(raw: string): string {
  return cleanRef(raw) ?? "item";
}

const SHORT = pythonRegex(String.raw`^(?:pr[-_#]+|#)?([0-9]+)\Z`, "i");
const LOCAL_PR = pythonRegex(String.raw`^pr-[1-9][0-9]*\Z`, "i");
const ITEM = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const CLAIM = pythonRegex(String.raw`^[A-Za-z0-9_.-]+\Z`);
const URL_LABEL = pythonRegex(String.raw`^https?:-`, "i");

// decorate() resolves the stored _clean_ref label with no remotes. Slashes and
// whitespace have already been removed, so a forge claim cannot be verified.
export function dispatchIdentity(repo: string, ref: string): Row {
  const local = { version: 1, kind: "local", namespace: repo, local_id: ref };
  if (LOCAL_PR.test(ref)) return { ...local, external: "unverified" };
  const short = SHORT.exec(ref);
  const split = ref.lastIndexOf("#");
  if (!short && split < 0 && !URL_LABEL.test(ref)) return local;
  const suffix = ref.slice(split + 1);
  const qualified = !short && split > 0 && ITEM.test(suffix);
  const raw = qualified ? ref.slice(0, split) : "";
  const name = raw.endsWith(".git") ? raw.slice(0, -4) : raw;
  return {
    version: 1,
    kind: "unverified",
    item_kind: short && ref.slice(0, 2).toLowerCase() === "pr" ? "pr" : "unknown",
    item_id: short?.[1] ?? (qualified ? suffix : ""),
    claim: CLAIM.test(name) ? name : "",
  };
}

export function sameClaim(open: Row | undefined, row: Row): boolean {
  const [one, two] = [open === undefined ? undefined : get(open, "claim"), get(row, "claim")];
  if (typeof one === "string" || typeof two === "string") return one === two;
  if ((one ?? null) === null || (two ?? null) === null) return (one ?? null) === (two ?? null);
  return deferNow("claims need Python equality");
}

/** `set(row["deferred"] or [])` raises for numbers and nested values: that is a Python crash. */
export function checkDeferred(row: Row): void {
  const value = get(row, "deferred");
  const scalar = (item: unknown): boolean => item === null || typeof item !== "object";
  if (value === undefined || value === null || typeof value === "string") return;
  if (Array.isArray(value) ? value.every(scalar) : typeof value === "object") return;
  deferNow("deferred rows need Python");
}

/** The `start` row of the retro that is still open for `repo` (`_retro_state`'s marker). */
export function openRetro(rows: readonly Row[], repo: string): Row | undefined {
  return retroWindow(rows, repo).open;
}

function retroWindow(
  rows: readonly Row[],
  repo: string,
): { open: Row | undefined; since: unknown } {
  let since: unknown;
  let open: Row | undefined;
  for (const row of rows) {
    if (get(row, "event") !== "retro" || get(row, "repo") !== repo) continue;
    if (get(row, "phase") === "start") open = row;
    else if (sameClaim(open, row)) {
      checkDeferred(row);
      since = truthy(open?.ts) ? open?.ts : row.ts;
      open = undefined;
    }
  }
  return { open, since };
}

/** `filing` rows of `repo` by reference; a later row replaces an earlier one. */
export function filings(rows: readonly Row[], repo: string): Map<string, Row> {
  const found = new Map<string, Row>();
  for (const row of rows) {
    const ref = get(row, "ref");
    if (get(row, "event") === "filing" && get(row, "repo") === repo && typeof ref === "string")
      found.set(ref, row);
  }
  return found;
}

/** The first upstream issue already recorded for this tracking issue (`_recorded_issue`). */
export function recordedIssue(
  rows: readonly Row[],
  ref: string,
  target: string,
): string | undefined {
  const prefix = `https://github.com/${target}/issues/`;
  for (const row of rows) {
    const issue = get(row, "issue");
    if (get(row, "event") !== "retro-upstream" || get(row, "ref") !== ref) continue;
    if (typeof issue !== "string" || !issue.startsWith(prefix)) continue;
    return ISSUE_NUMBER.test(issue.slice(prefix.length))
      ? issue
      : deferNow("recorded issue is not a plain issue URL");
  }
  return undefined;
}
