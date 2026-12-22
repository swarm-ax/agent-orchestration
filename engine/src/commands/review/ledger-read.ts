// The review ledger as `JsonlStore.iter_entries` reads it (orch_store.py; `_ledger_lines` and
// `_decode_lines` in orch_ledger.py and orch_ledger_fields.py): the numbered archives in order, then
// the active file, one JSON value per line, with `pos` counting every line. Only the dict rows of the
// asked events are returned. A layout only Python reads (a rollup index, ordered or split streams), a
// carriage return, a link or special file, or a rotation while reading defers. Only OSErrors (errno)
// are translated, to access errors where Python raises them; anything else propagates as thrown.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { basename, dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { DupKeyError, JsonDecodeError, PyOSError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyObject } from "../landing/forge/py-json.ts";
import { Defer } from "./report-text.ts";

/** An OSError or UnicodeError a strict read raises: the command asks to restore ledger access. */
export class LedgerAccessError extends PyOSError {}
/** `_decode_lines(validate=True)`: a line that is neither blank nor a JSON object. */
export class MalformedRowError extends Error {}

type Segment = { readonly fd: number; readonly stat: Stats };
/** A ledger row with its position among all ledger lines. */
export type Entry = readonly [pos: number, row: PyObject];
export interface ReadOptions {
  /** The `event` values kept; every other line is still counted. */
  readonly events: readonly string[];
  /** `strict=True`: an unreadable ledger raises instead of ending the rows. */
  readonly strict: boolean;
  readonly validate?: boolean;
  /** Runs after the last segment is read and before the rotation check (tests rotate there). */
  readonly afterRead?: () => void;
}

const ARCHIVE = pythonRegex(String.raw`^[0-9]{16}\Z`);
const BLANK = pythonRegex(String.raw`^\s*\Z`);
const CHUNK = 1 << 20;
/** `pyJsonLoads` defers above 200 nested containers, so a line with fewer brackets cannot. */
const BRACKETS = 200;
const defer = (reason: string): never => {
  throw new Defer(reason);
};

/** The error when it is an OSError (a Node error with an errno); anything else is rethrown. */
function osError(error: unknown): NodeJS.ErrnoException {
  if (error instanceof Error && typeof (error as NodeJS.ErrnoException).errno === "number")
    return error;
  throw error;
}
const missing = (error: unknown) => osError(error).code === "ENOENT";
/** An OSError of the store's revision stat (`_segment_stamp`, `_rollup`): raised even when lax. */
const unreachable = (error: unknown): never => {
  throw new LedgerAccessError(`the ledger cannot be reached (${String(osError(error).code)})`);
};

/** `os.path.realpath(path)` while the file itself is no link; `undefined` when its folder is missing. */
function located(path: string): string | undefined {
  let folder: string;
  try {
    folder = realpathSync(dirname(path));
  } catch (error) {
    return missing(error) ? undefined : unreachable(error);
  }
  return join(folder, basename(path));
}

/** `os.stat(path)` as the revision takes it: `undefined` when absent, else stats or the error. */
function stamp(path: string): Stats | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    return missing(error) ? undefined : unreachable(error);
  }
}

/** `_ledger_archives` without a rollup index: `<ledger>.archive-<16 digits>` in name order. */
function archives(real: string): string[] {
  const name = basename(real);
  let entries: string[];
  try {
    entries = readdirSync(dirname(real));
  } catch (error) {
    osError(error);
    return defer("the ledger folder cannot be listed"); // Python's glob lists nothing
  }
  const layout = [`${name}.order`, `${name}.usage.jsonl`];
  if (entries.some((entry) => layout.includes(entry) || entry.startsWith(`${name}.rollup`)))
    defer("an ordered, split or rolled-up ledger");
  const prefix = `${name}.archive-`;
  return entries
    .filter((entry) => entry.startsWith(prefix) && ARCHIVE.test(entry.slice(prefix.length)))
    .sort()
    .map((entry) => join(dirname(real), entry));
}

/** An error inside the read: raised when strict; lax, Python ends the rows, so the port defers. */
const failed = (strict: boolean, reason: string): never => {
  if (strict) throw new LedgerAccessError(reason);
  return defer(reason);
};
const failedOn = (error: unknown, strict: boolean, reason: string): never => {
  osError(error);
  return failed(strict, reason);
};

function close(fd: number, strict: boolean): void {
  try {
    closeSync(fd);
  } catch (error) {
    failedOn(error, strict, "the ledger cannot be closed");
  }
}

/** A plain-file segment; a missing active file is `undefined`, a missing archive Python's error. */
function open(path: string, strict: boolean, active: boolean): Segment | undefined {
  const gone = () => (active ? undefined : failed(strict, "a ledger archive is gone"));
  const link = stamp(path);
  if (link === undefined) return gone();
  if (link.isDirectory()) return failed(strict, "a ledger segment is a directory");
  if (!link.isFile()) return defer("a ledger segment is a link or a special file");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = osError(error).code;
    if (code === "ENOENT") return gone();
    if (code === "ELOOP") return defer("a ledger segment became a link");
    return failed(strict, "the ledger cannot be opened");
  }
  let stat: Stats;
  try {
    stat = fstatSync(fd);
  } catch (error) {
    close(fd, strict);
    return failedOn(error, strict, "the ledger cannot be read");
  }
  if (stat.isFile() && stat.ino === link.ino && stat.dev === link.dev) return { fd, stat };
  close(fd, strict);
  return defer("the ledger changed while opening");
}

/** The lines of one open segment, `\n` excluded; UTF-8 errors and `\r` are decided here. */
function* lines(fd: number, options: ReadOptions): Generator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const buffer = Buffer.alloc(CHUNK);
  let carry = "";
  for (;;) {
    let read: number;
    try {
      read = readSync(fd, buffer, 0, CHUNK, null);
    } catch (error) {
      return failedOn(error, options.strict, "the ledger cannot be read");
    }
    let text: string;
    try {
      text = carry + decoder.decode(buffer.subarray(0, read), { stream: read > 0 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_ENCODING_INVALID_ENCODED_DATA")
        throw error;
      // Python decodes in blocks, so which earlier lines it saw first is not known.
      return options.validate === true
        ? defer("an undecodable ledger under validation")
        : failed(options.strict, "the ledger is not UTF-8");
    }
    if (text.includes("\r")) defer("a ledger line ends with a carriage return");
    const parts = text.split("\n");
    carry = read > 0 ? (parts.pop() ?? "") : "";
    yield* parts.filter((part, index) => read > 0 || index < parts.length - 1 || part !== "");
    if (read === 0) return;
  }
}

/** A line that holds no asked event, no escape and few brackets can only be skipped. */
function skippable(line: string, options: ReadOptions): boolean {
  if (options.validate === true || line.includes("\\")) return false;
  if (options.events.some((event) => line.includes(event))) return false;
  let brackets = 0;
  for (const char of line)
    if ((char === "[" || char === "{") && ++brackets >= BRACKETS) return false;
  return true;
}

/** `json.loads(line)` as `_decode_lines` takes it; a kept row that repeats a key defers. */
function decoded(line: string, options: ReadOptions): PyObject | undefined | null {
  let value;
  try {
    value = pyJsonLoads(line);
  } catch (error) {
    if (error instanceof JsonDecodeError) return null;
    throw error;
  }
  if (!isDict(value)) return null;
  const event = value.get("event");
  if (typeof event !== "string" || !options.events.includes(event)) return undefined;
  try {
    pyJsonLoads(line, true);
  } catch (error) {
    if (!(error instanceof DupKeyError)) throw error;
    defer("a review row repeats a key");
  }
  return value;
}

function reject(segment: string, number: number): never {
  const name = Array.from(basename(segment));
  const shown = name.length <= 100 ? name.join("") : `${name.slice(0, 99).join("")}…`;
  throw new MalformedRowError(
    `repair malformed review ledger row in ${shown} line ${number} and rerun land-check`,
  );
}

function scan(segment: string, fd: number, options: ReadOptions, out: Entry[], at: number): number {
  let pos = at;
  let number = 0;
  for (const line of lines(fd, options)) {
    number++;
    const row = skippable(line, options) ? undefined : decoded(line, options);
    if (row === null && options.validate === true && !BLANK.test(line)) reject(segment, number);
    if (row) out.push([pos, row]);
    pos++;
  }
  return pos;
}

const same = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** Defers when the active file or the archive list is no longer the one that was read. */
function unchanged(real: string, active: Segment | undefined, listed: readonly string[]): void {
  let now: Stats | undefined;
  try {
    now = lstatSync(real, { throwIfNoEntry: false });
  } catch (error) {
    osError(error);
    return defer("the ledger changed while reading");
  }
  const moved = active === undefined ? now !== undefined : now?.ino !== active.stat.ino;
  if (moved || !same(listed, archives(real))) defer("the ledger rotated while reading");
}

/** `backend(path).iter_entries(strict=..., validate=...)` filtered to `options.events`. */
export function ledgerEntries(path: string, options: ReadOptions): Entry[] {
  const real = located(path);
  if (real === undefined) return [];
  if (stamp(`${real}.rollup`) !== undefined) defer("a rolled-up ledger");
  const active = open(real, options.strict, true);
  const out: Entry[] = [];
  try {
    const listed = archives(real);
    let pos = 0;
    for (const archive of listed) {
      const segment = open(archive, options.strict, false) as Segment;
      try {
        pos = scan(archive, segment.fd, options, out, pos);
      } finally {
        close(segment.fd, options.strict);
      }
    }
    if (active !== undefined) scan(real, active.fd, options, out, pos);
    options.afterRead?.();
    unchanged(real, active, listed);
  } finally {
    if (active !== undefined) close(active.fd, options.strict);
  }
  return out;
}
