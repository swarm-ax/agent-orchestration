import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

export type Row = Readonly<Record<string, unknown>>;

const LIMIT = 1 << 20;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const HUGE_INT = pythonRegex(String.raw`[0-9]{4000}`);
const NOT_JSON = pythonRegex(String.raw`NaN|Infinity`);
const NESTED = pythonRegex(String.raw`(?:[\[{][^\[{]*){200}`);
const ISSUE_NUMBER = pythonRegex(String.raw`^[1-9][0-9]*\Z`);

export const get = (row: Row, key: string): unknown =>
  Object.hasOwn(row, key) ? row[key] : undefined;

/** Python truthiness of a decoded JSON value. */
export function truthy(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value === "object" ? Object.keys(value).length > 0 : Boolean(value);
}

function openRegular(path: string): number {
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (fstatSync(fd).isFile()) return fd;
  } catch {
    // ELOOP, ENXIO, EACCES and the like end in the deferral below
  }
  if (fd >= 0) closeSync(fd);
  return deferNow("ledger is not a plain readable file");
}

/** The text of a small plain ledger; `undefined` while it is absent. Anything else defers. */
export function readLedger(path: string): string | undefined {
  if (isAbsent(path)) return undefined;
  const fd = openRegular(path);
  try {
    const size = fstatSync(fd).size;
    if (size > LIMIT) deferNow("ledger is too large");
    const bytes = Buffer.alloc(size + 1);
    let end = 0;
    for (let read = 1; read > 0 && end <= size; end += read)
      read = readSync(fd, bytes, end, size + 1 - end, null);
    if (end > size) deferNow("ledger changed while reading");
    return utf8.decode(bytes.subarray(0, end));
  } finally {
    closeSync(fd);
  }
}

function decode(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return NOT_JSON.test(line) ? deferNow("row needs Python json") : undefined;
  }
}

/** The JSON objects of the ledger in order; Python skips every other line the same way. */
export function parseRows(text: string): Row[] {
  if (text.includes("\r")) deferNow("ledger has carriage returns");
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const rows: Row[] = [];
  for (const line of lines) {
    if (HUGE_INT.test(line) || NESTED.test(line)) deferNow("row needs Python json");
    const value = decode(line);
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      rows.push(value as Row);
  }
  return rows;
}

function sameClaim(open: Row | undefined, row: Row): boolean {
  const [one, two] = [open === undefined ? undefined : get(open, "claim"), get(row, "claim")];
  if (typeof one === "string" || typeof two === "string") return one === two;
  if ((one ?? null) === null || (two ?? null) === null) return (one ?? null) === (two ?? null);
  return deferNow("claims need Python equality");
}

/** `set(row["deferred"] or [])` raises for numbers and nested values: that is a Python crash. */
function checkDeferred(row: Row): void {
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

export function retroWindow(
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
