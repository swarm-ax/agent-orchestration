// Python text rules that review reports depend on: text-mode line iteration, str.split() and int().
// `held` keeps a command that defers from printing or writing anything.

import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { absPath, expandUser as sharedExpandUser, pyJoin, pyNormpath } from "../shared/paths.ts";
import { Deferral as CommandDeferral, deferralReason } from "../shared/result.ts";

export { deferralReason };

// io.TextIOWrapper decodes 8192 bytes at a time, so an invalid byte only stops the lines of its chunk.
const CHUNK = 8192;
const SPACES = pythonRegex(String.raw`\s+`);
const INTEGER = pythonRegex(String.raw`^[+-]?[0-9]+(?:_[0-9]+)*\Z`);
// int() strips ASCII whitespace and the Unicode spaces it maps to " ", but not these.
const INT_REJECTS = pythonRegex("[\x1c-\x1f]");
// sys.get_int_max_str_digits() unless PYTHONINTMAXSTRDIGITS or -X int_max_str_digits sets it.
const MAX_STR_DIGITS = 4300;

/** The caller must let Python decide this input. */
export class Defer extends CommandDeferral {}

/** Where a command's lines and writes go. */
export interface Out {
  readonly print: (line: string) => void;
  /** Runs `change` once the lines before it reach the writer. */
  readonly write: (change: () => void) => void;
}

/** Each line and write passed on at once. */
export const direct = (print: (line: string) => void): Out => ({
  print,
  write: (change) => change(),
});

/** An `Out` that holds what it gets until `commit` passes it on. */
export interface Held extends Out {
  readonly commit: () => void;
}

/**
 * Runs `work` with its lines and writes held in order. A defer drops them, so a deferred command
 * printed and changed nothing and Python can run it whole. Any other end passes them on to `out` in
 * order, as Python printed and made them before it returned or raised; a write that fails there
 * raises in place of a later error, as Python's raised first. `commit` passes them on early, once
 * nothing can defer, before a change that cannot wait.
 */
export function held<T>(out: Out, work: (held: Held) => T): T {
  const queue: (string | (() => void))[] = [];
  const commit = (): void => {
    for (const next of queue.splice(0)) {
      if (typeof next === "string") out.print(next);
      else out.write(next);
    }
  };
  const push = (next: string | (() => void)): void => void queue.push(next);
  let result: T;
  try {
    result = work({ print: push, write: push, commit });
  } catch (error) {
    if (error instanceof CommandDeferral) queue.length = 0;
    else commit();
    throw error;
  }
  commit();
  return result;
}
/** The bytes are not UTF-8 (a UnicodeDecodeError in Python). */
export class Unreadable extends Error {}

export function isAscii(text: string): boolean {
  for (let at = 0; at < text.length; at++) if (text.charCodeAt(at) > 0x7f) return false;
  return true;
}

/** `str.split()` without a separator. */
export function pySplit(text: string): string[] {
  const trimmed = strip(text);
  return trimmed === "" ? [] : trimmed.split(SPACES);
}

const DIGIT = pythonRegex(String.raw`\d`);

// Unicode decimal digits occur in contiguous sets of ten, sometimes adjacent (math styles).
function decimal(char: string): string {
  const point = char.codePointAt(0);
  if (point === undefined || point < 128 || !DIGIT.test(char)) return char;
  let first = point;
  while (DIGIT.test(String.fromCodePoint(first - 1))) first--;
  return String((point - first) % 10);
}

/** `int(text)`, or undefined for a ValueError; values past 2**53 and texts past
 * Python's digit limit defer. */
export function pyInt(text: string): number | undefined {
  if (INT_REJECTS.test(text)) return undefined;
  const trimmed = strip(text);
  const value = isAscii(trimmed) ? trimmed : Array.from(trimmed, decimal).join("");
  if (!INTEGER.test(value)) return undefined;
  const number = value.replaceAll("_", "");
  if (number.length - (number.startsWith("+") || number.startsWith("-") ? 1 : 0) > MAX_STR_DIGITS)
    throw new Defer("Python's int digit limit decides");
  return safe(Number(number));
}

export function safe(value: number): number {
  if (!Number.isSafeInteger(value)) throw new Defer("integer beyond 2**53");
  return value;
}

function sequenceLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  return lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
}

/**
 * 2 when the bytes before `stop` are ED A0..BF starting a character: CPython waits for the byte that
 * completes the surrogate (and fails on the next chunk), while TextDecoder fails at once.
 */
function surrogateWait(bytes: Uint8Array, stop: number): number {
  if (stop < 2 || stop > bytes.length) return 0;
  const at = stop - 2;
  const second = bytes[stop - 1] ?? 0;
  if (bytes[at] !== 0xed || second < 0xa0 || second > 0xbf) return 0;
  let lead = at - 1;
  while (lead >= 0 && at - lead < 4 && ((bytes[lead] ?? 0) & 0xc0) === 0x80) lead--;
  const length = lead < 0 ? 0 : sequenceLength(bytes[lead] ?? 0);
  return length === 0 || lead + length <= at ? 2 : 0;
}

/** The lines `text` completes, searching it once; a "\r" ending a block waits for the next. */
function complete(text: string, parts: string[], final: boolean): string[] {
  const lines: string[] = [];
  const end = !final && text.endsWith("\r") ? text.length - 1 : text.length;
  const find = (char: string, after: number) => {
    const at = text.indexOf(char, after);
    return at < 0 ? end : at;
  };
  let [from, cr, lf] = [0, find("\r", 0), find("\n", 0)];
  for (let at = Math.min(cr, lf); at < end; at = Math.min(cr, lf)) {
    const piece = text.slice(from, at);
    lines.push(`${parts.length === 0 ? piece : parts.splice(0).join("") + piece}\n`);
    from = at + (at === cr && text[at + 1] === "\n" ? 2 : 1);
    if (cr < from) cr = find("\r", from);
    if (lf < from) lf = find("\n", from);
  }
  if (from < end) parts.push(text.slice(from, end));
  return lines;
}

/** Lines as iterating a file opened with encoding="utf-8" yields them (universal newlines). */
export function* textLines(bytes: Uint8Array): Generator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const parts: string[] = [];
  let fed = 0;
  let text = "";
  for (let start = 0; ; start += CHUNK) {
    const final = start >= bytes.length;
    const stop = Math.min(start + CHUNK, bytes.length);
    const until = final ? stop : stop - surrogateWait(bytes, stop);
    const carry = text.endsWith("\r") ? "\r" : "";
    try {
      const chunk = bytes.subarray(fed, until);
      text = carry + (final ? decoder.decode(chunk) : decoder.decode(chunk, { stream: true }));
    } catch {
      throw new Unreadable("invalid UTF-8");
    }
    fed = until;
    yield* complete(text, parts, final);
    if (final) break;
  }
  const rest = parts.join("");
  if (rest !== "") yield rest;
}

/**
 * `os.path.expanduser` for `~` and `~/...` with HOME set; other spellings defer. Like Python it drops
 * HOME's trailing slashes and falls back to `/`: the path names a checkout, not only a file.
 */
export function expandUser(path: string, home: string | undefined): string {
  const expanded = sharedExpandUser(path, home);
  if (expanded === undefined) throw new Defer("expanduser needs the password database");
  return expanded;
}

/** `abspath(expanduser(path))` from `cwd`, deferring as `expandUser` does. */
export function checkoutPath(path: string, cwd: string, home: string | undefined): string {
  const full = absPath(path, cwd, home);
  if (full === undefined) throw new Defer("expanduser needs the password database");
  return full;
}

/**
 * `--repo-dir` names a directory of the caller. Policy and git readers resolve a relative path
 * against this process, so where the two differ every one of them gets the caller's full path. In
 * the CLI they agree, and commands keep naming it as typed, as Python's do.
 */
export function anchorRepoDir(
  a: Record<string, unknown>,
  cwd: string,
  home: string | undefined,
): void {
  if (typeof a.repo_dir !== "string" || a.repo_dir === "") return;
  const dir = expandUser(a.repo_dir, home);
  // `dir` is already expanded: only join and normalize it, so HOME is read once.
  const theirs = pyNormpath(pyJoin(cwd, dir));
  if (theirs !== pyNormpath(pyJoin(process.cwd(), dir))) a.repo_dir = theirs;
}
