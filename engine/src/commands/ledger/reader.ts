// The one streaming reader of the ledger (`_ledger_snapshot` and `_ledger_lines` in orch_ledger.py):
// the numbered archives in order, then the active file, a line at a time, in memory that grows with
// its longest line and not with the ledger. A layout only Python reads (a rollup, ordered or split
// streams), a bare carriage return, a link or special file, or a rotation fails the read.
// Takes no lock and writes nothing.
import { isUtf8 } from "node:buffer";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";

/**
 * Why a read failed. `defer`: only Python reads this; `unreachable`: a path cannot be examined, which
 * Python raises even when not strict; `access`: an OSError of a strict read; `encoding`: not UTF-8.
 * @public
 */
export type ReadFailure = "defer" | "unreachable" | "access" | "encoding";

/** A line with `pos` among all ledger lines and its 1-based `number` in `segment`. */
export type LedgerLine = { pos: number; segment: string; number: number; text: string };

export type ReadRequest = {
  /**
   * Only lines that may hold one of these `event` values and one of these `ref` values: a line
   * holding neither a backslash nor 200 opening brackets is skipped unless an `"event"` key of it,
   * at any depth, has one of the events as its value, and it holds a ref as a quoted string. A
   * skipped line is not checked for being JSON; a yielded one must still be matched.
   */
  events?: readonly string[];
  refs?: readonly string[];
  /** Also fail when the active file or the archive list changed before the last line. */
  stable?: boolean;
  /** Read again, as `_ledger_snapshot` does, however often a rotation beats the archive listing. */
  follow?: boolean;
  /** Also yields a line with a NUL in its first two bytes, which may be UTF-16 or UTF-32. */
  alternate?: boolean;
  /** Fails before the line buffer would grow past this many bytes. */
  maxLine?: number;
  readArchives?: (listed: readonly string[]) => number | undefined;
  /** Throws the caller's error for a failed read; by default every failure defers. */
  fail?: (kind: ReadFailure, reason: string) => never;
  /** Runs after the last line, before the layout is checked again (tests rotate there). */
  afterRead?: () => void;
};
type Fail = NonNullable<ReadRequest["fail"]>;

const CHUNK = 256 * 1024;
/** JSON nested this deep defers in the Python-shaped decoder, so such a line is never skipped. */
export const BRACKETS = 200;
const ARCHIVE = pythonRegex(String.raw`^\.archive-[0-9]{16}\Z`);
const defers: Fail = (_kind, reason) => deferNow(reason);

const codeOf = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code !== "string") throw error;
  return code;
};

/** What follows the ledger's own name in every file beside it, such as `.order`. */
export function suffixesOf(real: string, fail: Fail = defers): string[] {
  let names: string[];
  try {
    names = readdirSync(dirname(real));
  } catch (error) {
    codeOf(error);
    return fail("defer", "the ledger folder cannot be listed");
  }
  const name = basename(real);
  return names
    .filter((entry) => entry.startsWith(`${name}.`))
    .map((entry) => entry.slice(name.length));
}

/**
 * `_ledger_archives` without a rollup: the numbered archives, oldest first; other names are not
 * segments. One listing decides the layout and the archives: retention may replace archives with a
 * rollup between two.
 */
export function archivesOf(real: string, fail: Fail = defers): string[] {
  const suffixes = suffixesOf(real, fail);
  if (suffixes.some((suffix) => suffix.startsWith(".rollup")))
    fail("defer", "rotated ledger segments");
  if (suffixes.includes(".order") || suffixes.includes(".usage.jsonl"))
    fail("defer", "split or ordered ledger");
  return suffixes
    .filter((suffix) => ARCHIVE.test(suffix))
    .sort()
    .map((suffix) => real + suffix);
}

/** `path` once, never through a link and never blocking; `undefined` when it does not exist. */
export function openSegment(path: string, fail: Fail): { fd: number; stat: Stats } | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT") return undefined;
    return fail(code === "ELOOP" || code === "ENXIO" ? "defer" : "access", "ledger unreadable");
  }
  try {
    const stat = fstatSync(fd);
    if (stat.isFile()) return { fd, stat };
    return fail(stat.isDirectory() ? "access" : "defer", "ledger segment is not a plain file");
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Whether a line of `block` holds `byte` or a needle; calls must move forwards through `block`. */
function finder(block: Buffer, needle: Buffer): (from: number, to: number) => boolean {
  let at = -1;
  return (from, to) => {
    if (at < from) {
      at = block.indexOf(needle, from);
      if (at < 0) at = block.length;
    }
    return at < to;
  };
}

const EVENT_KEY = Buffer.from('"event"');
const GAP: ReadonlySet<number> = new Set([0x20, 0x09, 0x3a]);

/**
 * Whether a line gives an `event` key, at any depth, one of `events`. It reads the value of each
 * `"event"` in the block once, so many names cost what one does.
 */
function keyed(block: Buffer, events: readonly string[]): (from: number, to: number) => boolean {
  const names = new Set(events);
  let at = -1;
  return (from, to) => {
    if (at < from) at = block.indexOf(EVENT_KEY, from);
    while (at >= 0 && at < to) {
      let next = at + EVENT_KEY.length;
      while (next < to && GAP.has(block[next] ?? 0)) next++;
      if (next < to && block[next] === 0x22) {
        const end = block.indexOf(0x22, next + 1);
        if (end > 0 && end < to && names.has(block.toString("latin1", next + 1, end))) return true;
      }
      at = block.indexOf(EVENT_KEY, next);
    }
    if (at < 0) at = block.length;
    return false;
  };
}

/** Whether the request may want a line of `block`; `undefined` when it wants every line. */
function wanted(block: Buffer, { events, refs, alternate }: ReadRequest) {
  if (events === undefined && refs === undefined) return undefined;
  const any = (values: readonly string[] | undefined) => {
    if (values === undefined) return () => true;
    const found = values.map((value) => finder(block, Buffer.from(`"${value}"`)));
    return (from: number, to: number) => found.some((holds) => holds(from, to));
  };
  const escaped = finder(block, Buffer.from("\\"));
  const event = events === undefined ? any(events) : keyed(block, events);
  const ref = any(refs);
  const opening = [0x7b, 0x5b].map((byte) => ({ byte, at: block.indexOf(byte) }));
  const deep = (from: number, to: number): boolean => {
    if (to - from < BRACKETS) return false;
    let count = 0;
    for (const next of opening) {
      if (next.at >= 0 && next.at < from) next.at = block.indexOf(next.byte, from);
      while (next.at >= 0 && next.at < to && count < BRACKETS) {
        count++;
        next.at = block.indexOf(next.byte, next.at + 1);
      }
    }
    return count >= BRACKETS;
  };
  const nul = alternate === true ? finder(block, Buffer.from([0])) : () => false;
  return (from: number, to: number): boolean =>
    nul(from, Math.min(from + 2, to)) ||
    (event(from, to) && ref(from, to)) ||
    escaped(from, to) ||
    deep(from, to);
}

/** Python also splits on bare CR, which the LF-based ledger readers defer. */
export function hasBareCarriageReturn(block: Buffer): boolean {
  for (let at = block.indexOf(0x0d); at >= 0; at = block.indexOf(0x0d, at + 2))
    if (at + 1 === block.length || block[at + 1] !== 0x0a) return true;
  return false;
}

/** End of a line after dropping a trailing CR from its CRLF delimiter. */
export function lineEnd(block: Buffer, from: number, to: number): number {
  return to > from && block[to - 1] === 0x0d ? to - 1 : to;
}

/** The blocks of whole lines of one open segment, checked for size, bare CR and UTF-8. */
function* blocks(fd: number, fail: Fail, maxLine = Infinity): Generator<Buffer> {
  let buffer = Buffer.alloc(CHUNK);
  let held = 0;
  // Another writer may append meanwhile, so the bytes read decide, not the size at the start.
  for (let read = 1; read > 0;) {
    try {
      read = readSync(fd, buffer, held, buffer.length - held, null);
    } catch (error) {
      codeOf(error);
      fail("access", "ledger unreadable");
    }
    const end = held + read;
    // No byte of a multi-byte UTF-8 sequence is a newline, so whole lines are checked together.
    const cut = read === 0 ? end : buffer.subarray(0, end).lastIndexOf(0x0a) + 1;
    if (cut > 0) {
      const block = buffer.subarray(0, cut);
      if (hasBareCarriageReturn(block)) fail("defer", "ledger has carriage returns");
      if (!isUtf8(block)) fail("encoding", "the ledger is not UTF-8");
      yield block;
      buffer.copyWithin(0, cut, end);
    }
    held = end - cut;
    // A row that fills the buffer grows it: Python reads a row of any length.
    if (held === buffer.length) {
      if (held >= maxLine) fail("defer", "ledger line exceeds the read bound");
      const grown = Buffer.alloc(Math.min(2 * held, maxLine));
      buffer.copy(grown);
      buffer = grown;
    }
  }
}

/** The lines of one segment as Python's text mode splits them, without their newlines. */
export function* linesOf(
  fd: number,
  segment: string,
  request: ReadRequest,
  seen: { pos: number },
): Generator<LedgerLine> {
  const fail = request.fail ?? defers;
  let number = 0;
  for (const block of blocks(fd, fail, request.maxLine)) {
    const want = wanted(block, request);
    for (let from = 0; from < block.length;) {
      let to = block.indexOf(0x0a, from);
      if (to < 0) to = block.length;
      const pos = seen.pos++;
      number++;
      const end = lineEnd(block, from, to);
      if (want === undefined || want(from, end))
        yield { pos, segment, number, text: block.toString("utf8", from, end) };
      from = to + 1;
    }
  }
}

/** Decode a journal stream without changing the bytes it hashes. */
export function* streamLedgerLines(
  chunks: Iterable<Buffer>,
  fail: Fail = defers,
  onUnterminated?: () => void,
): Generator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const decode = (chunk?: Buffer): string => {
    try {
      return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
    } catch (error) {
      if (error instanceof TypeError) return fail("encoding", "the ledger is not UTF-8");
      throw error;
    }
  };
  let pending = "";
  for (const chunk of chunks) {
    const lines = decode(chunk).split("\n");
    lines[0] = pending + lines[0];
    pending = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.includes("\r")) fail("defer", "ledger has carriage returns");
      yield line;
    }
  }
  pending += decode();
  if (pending.includes("\r")) fail("defer", "ledger has carriage returns");
  if (pending !== "") {
    onUnterminated?.();
    yield pending;
  }
}

/** `os.path.realpath` of a ledger that is no link itself; `undefined` when its folder is missing. */
export function located(path: string, fail: Fail): string | undefined {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch (error) {
    const code = codeOf(error);
    return code === "ENOENT"
      ? undefined
      : fail("unreachable", `the ledger cannot be reached (${code})`);
  }
}

export function named(path: string, fail: Fail): Stats | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    return fail("unreachable", `the ledger cannot be reached (${codeOf(error)})`);
  }
}

// Synchronous dynamic scope, like Python's ledger snapshot. Nested turns restore their caller.
let snapshot: { path: string; lines: readonly LedgerLine[] } | undefined;

export function resetLedgerSnapshot(): void {
  snapshot = undefined;
}

export function withLedgerSnapshot<T>(
  path: string,
  lines: readonly LedgerLine[],
  work: () => T,
): T {
  const previous = snapshot;
  snapshot = { path, lines };
  try {
    return work();
  } finally {
    snapshot = previous;
  }
}

/**
 * The lines of the ledger at `path`, oldest first. The active file is opened before the archives are
 * listed and must still have its name after that, so a rotation in between can neither hide a segment
 * nor repeat one. The layout is checked again after the last line, because a listing is not atomic
 * and can miss both an archive and the rollup that replaced it. So a caller answers only after it
 * has taken every line.
 */
export function* ledgerLines(path: string, request: ReadRequest = {}): Generator<LedgerLine> {
  if (snapshot?.path === path) {
    yield* snapshot.lines;
    request.afterRead?.();
    return;
  }
  yield* diskLines(path, request);
}

function* archiveLines(
  listed: readonly string[],
  request: ReadRequest,
  seen: { pos: number },
): Generator<LedgerLine> {
  const fail = request.fail ?? defers;
  for (const archive of listed) {
    const segment = openSegment(archive, fail) ?? fail("access", "ledger archive is gone");
    try {
      for (const line of linesOf(segment.fd, archive, request, seen)) yield line;
    } finally {
      closeSync(segment.fd);
    }
  }
}

function* diskLines(path: string, request: ReadRequest): Generator<LedgerLine> {
  const fail = request.fail ?? defers;
  // A loop, so that a read again never holds the descriptors of the attempts before it.
  for (let retry = true; ; retry = false) {
    const real = located(path, fail);
    if (real === undefined) return;
    const active = openSegment(real, fail);
    try {
      const listed = archivesOf(real, fail);
      const current = (): boolean => {
        const now = named(real, fail);
        return now?.ino === active?.stat.ino && now?.dev === active?.stat.dev;
      };
      const kept = (names: readonly string[]): boolean =>
        current() && names.join("\n") === listed.join("\n");
      const firstWrite = (): boolean => retry && active === undefined && listed.length === 0;
      if (!current()) {
        if (request.follow !== true && !firstWrite()) fail("defer", "ledger rotated while reading");
        continue;
      }
      const reduced = request.readArchives?.(listed);
      const seen = { pos: reduced ?? 0 };
      if (reduced === undefined) yield* archiveLines(listed, request, seen);
      if (active !== undefined)
        for (const line of linesOf(active.fd, real, request, seen)) yield line;
      request.afterRead?.();
      const after = archivesOf(real, fail);
      if (request.stable !== true || kept(after)) return;
      if (!firstWrite() || after.length > 0) fail("defer", "ledger rotated while reading");
    } finally {
      if (active !== undefined) closeSync(active.fd);
    }
  }
}
