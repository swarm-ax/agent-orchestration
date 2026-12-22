// The review ledger as `JsonlStore.iter_entries` reads it (orch_store.py; `_ledger_lines` and
// `_decode_lines` in orch_ledger.py and orch_ledger_fields.py): the numbered archives in order, then
// the active file, one JSON value per line, with `pos` counting every line. Only the dict rows of the
// asked events are returned. A layout only Python reads (a rollup index, ordered or split streams), a
// carriage return, a segment that is not a plain file, or a rotation while reading defers.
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
import { JsonDecodeError, PyOSError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads } from "../landing/forge/py-json.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { Defer } from "./report-text.ts";

/** An OSError or UnicodeError a strict read raises: the command asks to restore ledger access. */
export class LedgerAccessError extends PyOSError {}
/** `_decode_lines(validate=True)`: a line that is neither blank nor a JSON object. */
export class MalformedRowError extends Error {}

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
/** `pyJsonLoads` defers at this depth, so a line with this many brackets is always decoded. */
const BRACKETS = 200;
const defer = (reason: string): never => {
  throw new Defer(reason);
};

/** `os.path.realpath(path)` while the file itself is no link; `undefined` when its folder is missing. */
function located(path: string): string | undefined {
  let folder: string;
  try {
    folder = realpathSync(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return defer("the ledger folder needs Python to resolve");
  }
  return join(folder, basename(path));
}

/** `_ledger_archives` without a rollup index: `<ledger>.archive-<16 digits>` in name order. */
function archives(real: string): string[] {
  const name = basename(real);
  let entries: string[];
  try {
    entries = readdirSync(dirname(real));
  } catch {
    return defer("the ledger folder cannot be listed");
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

const failed = (strict: boolean, reason: string): never => {
  if (strict) throw new LedgerAccessError(reason);
  return defer(reason);
};

/** Opens a segment that must be a plain file; `undefined` when it does not exist. */
function open(path: string, strict: boolean): { fd: number; stat: Stats } | undefined {
  const link = lstatSync(path, { throwIfNoEntry: false });
  if (link === undefined) return undefined;
  if (!link.isFile()) defer("a ledger segment is not a plain file");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defer("the ledger rotated");
    return failed(strict, "the ledger cannot be opened");
  }
  const stat = fstatSync(fd);
  if (stat.isFile() && stat.ino === link.ino && stat.dev === link.dev) return { fd, stat };
  closeSync(fd);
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
    } catch {
      return failed(options.strict, "the ledger cannot be read");
    }
    let text: string;
    try {
      text = carry + decoder.decode(buffer.subarray(0, read), { stream: read > 0 });
    } catch {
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
  } catch {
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

/** `backend(path).iter_entries(strict=..., validate=...)` filtered to `options.events`. */
export function ledgerEntries(path: string, options: ReadOptions): Entry[] {
  const real = located(path);
  if (real === undefined) return [];
  const active = open(real, options.strict);
  const out: Entry[] = [];
  try {
    const listed = archives(real);
    let pos = 0;
    for (const archive of listed) {
      const segment = open(archive, options.strict) ?? defer("the ledger rotated");
      try {
        pos = scan(archive, segment.fd, options, out, pos);
      } finally {
        closeSync(segment.fd);
      }
    }
    if (active !== undefined) scan(real, active.fd, options, out, pos);
    options.afterRead?.();
    const now = lstatSync(real, { throwIfNoEntry: false });
    const moved = active === undefined ? now !== undefined : now?.ino !== active.stat.ino;
    if (moved || !same(listed, archives(real))) defer("the ledger rotated while reading");
  } finally {
    if (active !== undefined) closeSync(active.fd);
  }
  return out;
}
