// The review ledger as `JsonlStore.iter_entries` reads it (orch_store.py; `_ledger_lines` and
// `_decode_lines` in orch_ledger.py and orch_ledger_fields.py), over the one streaming reader
// (`ledgerLines`): the numbered archives in order, then the active file, one JSON value per line, with
// `pos` counting every line. Only the dict rows of the asked events are returned. A layout only Python
// reads (a rollup index, ordered or split streams), a carriage return, a link or special file, or a
// rotation while reading defers. Only OSErrors (errno) are translated, to access errors where Python
// raises them; anything else propagates as thrown.
import { lstatSync } from "node:fs";
import { basename } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { DupKeyError, JsonDecodeError, PyOSError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyJson, type PyObject } from "../landing/forge/py-json.ts";
import { ledgerLines, type ReadFailure, type ReadRequest } from "../ledger/reader.ts";
import { Defer } from "./report-text.ts";

/** An OSError or UnicodeError a strict read raises: the command asks to restore ledger access. */
export class LedgerAccessError extends PyOSError {}
/** `_decode_lines(validate=True)`: a line that is neither blank nor a JSON object. */
export class MalformedRowError extends Error {}

/** A ledger row with its position among all ledger lines. */
export type Entry = readonly [pos: number, row: PyObject];
export interface ReadOptions {
  /** The `event` values kept; omit to keep every dict row. Every other line is still counted. */
  readonly events?: readonly string[];
  /** `strict=True`: an unreadable ledger raises instead of ending the rows. */
  readonly strict: boolean;
  /** Python JSON semantics for an unbound receipt recheck after lock acquisition. */
  readonly lastKeyWins?: boolean;
  readonly validate?: boolean;
  /** Defer on a marked row, for a caller that would otherwise drop what `json.loads` reads. */
  readonly refuseMark?: boolean;
  /** Runs after the last segment is read and before the rotation check (tests rotate there). */
  readonly afterRead?: () => void;
}

const BLANK = pythonRegex(String.raw`^\s*\Z`);
/** `pyJsonLoads` defers above 200 nested containers, so a line with fewer brackets cannot. */
const BRACKETS = 200;
/** Python refuses int text past PYTHONINTMAXSTRDIGITS digits, which is never set below 640. */
const DIGITS = pythonRegex(String.raw`[0-9]{641}`);

/**
 * A failed read as Python's store ends it: a path it cannot stat raises, strict or not; a strict
 * read raises an OSError or UnicodeError; a lax one ends the rows, which the port cannot tell from
 * the rows it read, so it defers. Under validation Python decodes in blocks, so which earlier lines
 * it saw first is not known and an undecodable ledger defers.
 */
function failure(options: ReadOptions): NonNullable<ReadRequest["fail"]> {
  return (kind: ReadFailure, reason: string): never => {
    const raised = kind === "encoding" ? options.validate !== true : kind === "access";
    if (kind === "unreachable" || (options.strict && raised)) throw new LedgerAccessError(reason);
    throw new Defer(
      kind === "encoding" && options.validate === true
        ? "an undecodable ledger under validation"
        : reason,
    );
  };
}

/**
 * The store's own stat of its rollup index and active file (`_rollup`, `_segment_stamp`), which
 * Python takes outside the read, so an errno there but ENOENT raises even when the read is lax.
 */
function probe(path: string): void {
  for (const name of [`${path}.rollup`, path])
    try {
      lstatSync(name);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (typeof code !== "string" || !(error instanceof Error)) throw error;
      if (code !== "ENOENT") throw new LedgerAccessError(`the ledger cannot be reached (${code})`);
    }
}

/** An OSError escaping the reader (a close, an fstat) is a read error; anything else propagates. */
function escaped(error: unknown, fail: NonNullable<ReadRequest["fail"]>): never {
  const errno = error instanceof Error && typeof (error as NodeJS.ErrnoException).errno;
  if (errno === "number" && !(error instanceof PyOSError))
    return fail("access", "the ledger cannot be read");
  throw error;
}

/** More than `BRACKETS` opening brackets, inside strings too. */
function deep(text: string): boolean {
  let count = 0;
  for (const bracket of ["{", "["])
    for (let at = text.indexOf(bracket); at >= 0; at = text.indexOf(bracket, at + 1))
      if (++count >= BRACKETS) return true;
  return false;
}

/**
 * The line's object as `JSON.parse` reads it where that is `json.loads`' answer, else `undefined`.
 * Both read the same grammar; Python also reads NaN and Infinity (which `JSON.parse` refuses) and
 * refuses deep nesting and long integers (which this leaves to the Python-shaped decoder).
 */
function parsed(text: string): Readonly<Record<string, unknown>> | undefined {
  if (text.length >= BRACKETS && deep(text)) return undefined;
  if (text.length > 640 && DIGITS.test(text)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The kept row's value, read once with the check for repeated keys, which defer. */
export function reviewJson(line: string): PyJson {
  try {
    return pyJsonLoads(line, true);
  } catch (error) {
    if (error instanceof DupKeyError) throw new Defer("a review row repeats a key");
    throw error;
  }
}

/** `json.loads(line)` as `_decode_lines` takes it; a kept row that repeats a key defers. */
function decoded(line: string, options: ReadOptions): PyObject | undefined | null {
  const asked = (event: unknown) =>
    options.events === undefined || (typeof event === "string" && options.events.includes(event));
  // `json.loads` reads the bytes, so Python accepts the mark that `JSON.parse` refuses.
  if (options.refuseMark === true && line.startsWith("\uFEFF"))
    throw new Defer("a review row starts with a byte order mark");
  const quick = parsed(line);
  if (quick !== undefined && !asked(Object.hasOwn(quick, "event") ? quick["event"] : undefined))
    return undefined;
  let value;
  try {
    value =
      quick === undefined || options.lastKeyWins === true ? pyJsonLoads(line) : reviewJson(line);
  } catch (error) {
    if (error instanceof JsonDecodeError) return null;
    throw error;
  }
  if (!isDict(value)) return null;
  if (!asked(value.get("event"))) return undefined;
  if (quick === undefined && options.lastKeyWins !== true) reviewJson(line);
  return value;
}

/** `reviewJson` of a history line; one that is not JSON holds the review as a malformed row. */
export function historyRow(line: string, segment: string, number: number): PyJson {
  try {
    return reviewJson(line);
  } catch (error) {
    if (error instanceof JsonDecodeError) rejectMalformed(segment, number);
    throw error;
  }
}

export function rejectMalformed(segment: string, number: number): never {
  const name = Array.from(basename(segment));
  const shown = name.length <= 100 ? name.join("") : `${name.slice(0, 99).join("")}…`;
  throw new MalformedRowError(
    `repair malformed review ledger row in ${shown} line ${number} and rerun land-check`,
  );
}

/**
 * `backend(path).iter_entries(strict=..., validate=...)` filtered to `options.events`, each row as it
 * is read, so a caller keeps only what it needs. A read can still fail after its last row (a
 * rotation), so a caller acts only once the rows are done. Without validation the reader skips,
 * unparsed, the lines that cannot hold an asked event; under it every line is parsed, as Python
 * parses it.
 */
export function* reviewEntries(path: string, options: ReadOptions): Generator<Entry> {
  const fail = failure(options);
  const request: ReadRequest = {
    ...(options.validate === true || options.events === undefined
      ? {}
      : { events: options.events }),
    stable: true,
    fail,
    ...(options.afterRead === undefined ? {} : { afterRead: options.afterRead }),
  };
  probe(path);
  try {
    for (const { pos, segment, number, text } of ledgerLines(path, request)) {
      const row = decoded(text, options);
      if (row === null && options.validate === true && !BLANK.test(text))
        rejectMalformed(segment, number);
      if (row) yield [pos, row];
    }
  } catch (error) {
    escaped(error, fail);
  }
}

/** Every row `reviewEntries` reads, once the read is done. */
export const ledgerEntries = (path: string, options: ReadOptions): Entry[] =>
  Array.from(reviewEntries(path, options));
