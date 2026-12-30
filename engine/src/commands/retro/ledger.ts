import { closeSync, fstatSync } from "node:fs";

import { deferNow, refuseLedger } from "../../commands-retro/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import {
  archivesOf,
  ledgerLines,
  linesOf,
  located,
  openSegment,
  type ReadRequest,
} from "../ledger/reader.ts";
import { linksToRegularFile } from "./deferred-guards.ts";

export type Row = Readonly<Record<string, unknown>>;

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

const fail: NonNullable<ReadRequest["fail"]> = (kind, reason) => {
  if (
    kind === "defer" &&
    (reason === "rotated ledger segments" ||
      reason === "split or ordered ledger" ||
      reason === "ledger has carriage returns")
  )
    deferNow(reason);
  return refuseLedger(reason);
};

function segmentFailure(
  path: string,
  onFail: NonNullable<ReadRequest["fail"]>,
): NonNullable<ReadRequest["fail"]> {
  return (kind, reason) => {
    if (kind === "defer" && linksToRegularFile(path)) deferNow("linked ledger segment");
    return onFail(kind, reason);
  };
}

/** The text of one ledger segment, or `undefined` while it is absent. */
export function readLedger(
  path: string,
  onFail: NonNullable<ReadRequest["fail"]> = fail,
): string | undefined {
  const segment = openSegment(path, segmentFailure(path, onFail));
  if (segment === undefined) return undefined;
  const { fd, stat } = segment;
  try {
    const lines: string[] = [];
    for (const { text } of linesOf(fd, path, { fail: onFail }, { pos: 0 })) lines.push(text);
    const after = fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
      return onFail("defer", "ledger changed while reading");
    return lines.join("\n");
  } finally {
    closeSync(fd);
  }
}

export function requireCleanArchives(ledger: string, blocked: ReadonlySet<string>): string[] {
  const real = located(ledger, fail);
  const archives = real === undefined ? [] : archivesOf(real, fail);
  for (const archive of archives) {
    const text = readLedger(archive);
    if (text === undefined) refuseLedger("ledger archive disappeared");
    for (const row of parseRows(text)) {
      const event = get(row, "event");
      if (typeof event === "string" && blocked.has(event))
        deferNow("archive contains relevant retro event");
    }
  }
  return archives;
}

function decode(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return NOT_JSON.test(line) ? refuseLedger("unsupported ledger JSON value") : undefined;
  }
}

/** The JSON objects of the ledger in order; Python skips every other line the same way. */
export function parseRows(text: string): Row[] {
  const normalized = text.replaceAll("\r\n", "\n");
  if (normalized.includes("\r")) deferNow("ledger has carriage returns");
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const rows: Row[] = [];
  for (const line of lines) {
    if (HUGE_INT.test(line) || NESTED.test(line)) refuseLedger("unsupported ledger JSON value");
    const value = decode(line);
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      rows.push(value as Row);
  }
  return rows;
}

// A retro may span rotations. Replay numbered archives in ledger order, including
// releases that supersede an archived confirmation. Only retain report events.
export function reportRows(ledger: string, events: readonly string[]): Row[] {
  const rows: Row[] = [];
  for (const { text } of ledgerLines(ledger, {
    stable: true,
    events,
    fail: segmentFailure(ledger, fail),
  })) {
    for (const row of parseRows(text)) {
      if (typeof row.event === "string" && events.includes(row.event)) rows.push(row);
    }
  }
  return rows;
}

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

function sameClaim(open: Row | undefined, row: Row): boolean {
  const [one, two] = [open === undefined ? undefined : get(open, "claim"), get(row, "claim")];
  if (typeof one === "string" || typeof two === "string") return one === two;
  if ((one ?? null) === null || (two ?? null) === null) return (one ?? null) === (two ?? null);
  return refuseLedger("recorded retro claims must be text");
}

/** `set(row["deferred"] or [])` raises for numbers and nested values: that is a Python crash. */
function checkDeferred(row: Row): void {
  const value = get(row, "deferred");
  const scalar = (item: unknown): boolean => item === null || typeof item !== "object";
  if (value === undefined || value === null || typeof value === "string") return;
  if (Array.isArray(value) ? value.every(scalar) : typeof value === "object") return;
  refuseLedger("invalid deferred rows in the ledger");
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
