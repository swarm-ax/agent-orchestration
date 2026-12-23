// The one-line texts holds show for forge and adapter failures (`_single_line`, `_forge_message`,
// `_command_error`), the guard that lets Python decide text its Unicode tables would decide, and the
// output a defer drops.
import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import {
  CalledProcessError,
  JsonDecodeError,
  PyOSError,
  PyUnicodeError,
  PyValueError,
  TimeoutExpired,
} from "./errors.ts";
import { UNSTABLE } from "./printable-unstable.ts";

export { UNSTABLE, UNSTABLE_VERSIONS } from "./printable-unstable.ts";

/** A redaction hook such as `redact_secret_values`; it must not add astral characters. */
export type Redact = (text: string) => string;
/** Whether `redact(head + " " + rest)` starts with `redact(head)` for a `rest` starting `next`. */
export type Cut = (head: string, next: string) => boolean;

const TRAILING_NEWLINE = pythonRegex(String.raw`\r?\n\Z`);
const LINE_BREAK = pythonRegex("[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]");
const CSI = pythonRegex(String.raw`\x1b\[[0-?]*[ -/]*[@-~]`);
// Printable non-ASCII punctuation forge messages use; none has a case or is a digit.
const PRINTABLE = "\u2014\u2018\u2019\u02bc\u2032";

/** Non-ASCII Python spaces, separators, controls and format characters: never printable. */
function unprintable(code: number): boolean {
  return (
    (code >= 0x7f && code <= 0xa0) ||
    code === 0xad ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202f) ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** `char.isprintable()`; other non-ASCII characters defer to Python's tables. */
export function printable(char: string): boolean {
  const code = char.charCodeAt(0);
  if (code < 0x20 || unprintable(code)) return false;
  if (code < 0x7f || PRINTABLE.includes(char)) return true;
  throw new Defer("Python's Unicode tables decide whether this character is printable");
}

// Python's unprintable categories, read from the engine's Unicode tables as `pyRepr` in
// core/policy-text.ts reads them.
const UNPRINTABLE = pythonRegex(String.raw`[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}`);
const UNASSIGNED = pythonRegex(String.raw`^\p{Cn}$`);
/** UNSTABLE's ranges, in order. */
const RANGES = UNSTABLE.slice(0, -1)
  .split(",")
  .map((item) => item.split("-").map((hex) => Number.parseInt(hex, 16)));

/** Whether `point`'s printability differs between the Unicode versions Python 3.10 on reads. */
export function isUnstablePoint(point: number): boolean {
  let [low, high] = [0, RANGES.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [first = 0, last = first] = RANGES[middle] ?? [];
    if (point < first) high = middle - 1;
    else if (point > last) low = middle + 1;
    else return true;
  }
  return false;
}

/** Whether these tables are Unicode 17's: U+088F is assigned (in 17.0) and U+0558 not yet (18.0).
 * Outside UNSTABLE, their category then gives every supported Python's `isprintable()`. */
export const readsUnicode17 = (unassigned: (char: string) => boolean): boolean =>
  !unassigned("\u088f") && unassigned("\u0558");
const SEVENTEEN = readsUnicode17((char) => UNASSIGNED.test(char));

/** `text.isprintable()`, from the engine's tables when they are Unicode 17's (`tables`) and the
 * text has no UNSTABLE code point, else undefined. With other tables it answers ASCII, the
 * punctuation forge messages use and, with `latin`, U+00A1-U+036F, which every Python from 3.10 on
 * has assigned (since Unicode 5.0) and printable but the soft hyphen. */
export function printableAnswer(
  text: string,
  latin: boolean,
  tables = SEVENTEEN,
): boolean | undefined {
  let known = true;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || unprintable(code)) return false;
    if (code < 0x7f || PRINTABLE.includes(char)) continue;
    if (!tables) known &&= latin && code >= 0xa1 && code <= 0x36f;
    else if (isUnstablePoint(code)) known = false;
    else if (UNPRINTABLE.test(char)) return false;
  }
  return known ? true : undefined;
}

/** Why `printableText` defers with the engine's Unicode 17 tables. */
export const UNICODE_VERSION = "Python's Unicode version decides whether this text is printable";

/** `printableAnswer`, deferring where Python's Unicode decides. */
export function printableText(text: string, latin: boolean, tables = SEVENTEEN): boolean {
  const answer = printableAnswer(text, latin, tables);
  if (answer !== undefined) return answer;
  if (tables) throw new Defer(UNICODE_VERSION);
  throw new Defer("Python's Unicode tables decide whether this text is printable");
}

/** `text.isprintable()`. */
export const isPrintableText = (text: string): boolean => printableText(text, false);

/** `name.isprintable()` for a check name. */
export const isPrintableName = (text: string): boolean => printableText(text, true);

/** `text.isprintable()` decided without Python: other (C), line, paragraph and space separators
 * but the space are unprintable. */
export const pyIsPrintable = (text: string): boolean => !UNPRINTABLE.test(text);

// Python's `str.strip` spaces: Unicode's White_Space and the separators U+001C-U+001F.
const NONSPACE = pythonRegex(String.raw`\S`);

/** `text.strip() != ""`. */
export const pyNonblank = (text: string): boolean => NONSPACE.test(text);

/** Text a Python `re` pattern reads the same way here: no case, `\w` or `\d` question is open. */
export function regexSafe(text: string): string {
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code > 0x7f && !unprintable(code) && !PRINTABLE.includes(char))
      throw new Defer("Python's Unicode tables decide how its regex reads this text");
  }
  return text;
}

/** `re.findall` of a pattern with one group that always takes part. */
export const findAll = (pattern: RegExp, text: string): string[] =>
  text.split(pattern).filter((_, index) => index % 2 === 1);

/** `re.sub(r"\r?\n\Z", "", text)`. */
const dropTrailingNewline = (text: string): string => text.replace(TRAILING_NEWLINE, "");

/** `text.rstrip(" \t")`. */
function rstripSpaceTab(text: string): string {
  let end = text.length;
  while (end > 0 && " \t".includes(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

/** `not re.sub(r"\r?\n\Z", "", text).strip(" \t")`; the left side cannot change the answer. */
export const isBlank = (text: string): boolean => rstripSpaceTab(dropTrailingNewline(text)) === "";

/** `_single_line`: one line without its trailing newline and right spaces, else null. */
export function singleLine(raw: unknown): string | null {
  const text = typeof raw === "string" ? dropTrailingNewline(raw) : "";
  return text !== "" && !LINE_BREAK.test(text) ? rstripSpaceTab(text) : null;
}

/** The 400 characters `head` shows, if `cut` says no text after the space can change them. */
function settled(head: string, next: string, redact?: Redact, cut?: Cut): string | null {
  const shown = redact ? redact(head) : head;
  return (cut ? cut(head, next) : !redact) && shown.length >= 400 ? shown.slice(0, 400) : null;
}

/** `_forge_message`: escapes dropped, unprintables as spaces, spaces collapsed, 400 characters. It
 * stops at a space `cut` allows (any, without a hook), checking each to 4096, then doublings. */
export function forgeMessage(message: string | null, redact?: Redact, cut?: Cut): string {
  const text = (message ?? "").split(CSI).join("");
  const words: string[] = [];
  let [from, size, limit] = [-1, 0, 400];
  for (let at = 0; at <= text.length; at++) {
    const char = text.charAt(at);
    const kept = char !== "" && char !== " " && printable(char);
    if (kept && from < 0 && size >= limit) {
      const shown = settled(words.join(" "), char, redact, cut);
      if (shown !== null) return shown;
      limit = size < 4096 ? size : size * 2;
    }
    if (kept && from < 0) from = at;
    if (!kept && from >= 0) {
      words.push(text.slice(from, at));
      size += at - from + 1;
      from = -1;
    }
  }
  const shown = words.join(" ");
  return (redact ? redact(shown) : shown).slice(0, 400);
}

/** `_command_error`: the one-line reason a failed `program` run shows. */
export function commandError(exc: unknown, program = "gh", redact?: Redact, cut?: Cut): string {
  if (exc instanceof CalledProcessError)
    return forgeMessage(exc.stderr, redact, cut) || `${program} exited ${exc.returncode}`;
  if (exc instanceof TimeoutExpired)
    return `${program} timed out after ${String(exc.timeout)} seconds`;
  if (exc instanceof PyOSError)
    return `cannot run ${program}: ${forgeMessage(exc.strerror, redact)}`;
  if (
    exc instanceof PyValueError &&
    !(exc instanceof PyUnicodeError) &&
    !(exc instanceof JsonDecodeError)
  )
    return forgeMessage(exc.message, redact);
  return `invalid ${program} response`;
}

/** Runs `work` with the lines it prints held until it ends. A defer drops them, so a deferred
 * command prints nothing and Python can run it whole (#1646 F1); after any other error they still
 * come out, as Python printed them before it raised. */
export function heldOutput<T>(
  out: (line: string) => void,
  work: (held: (line: string) => void) => T,
): T {
  const lines: string[] = [];
  try {
    return work((line) => void lines.push(line));
  } catch (error) {
    if (error instanceof Defer) lines.length = 0;
    throw error;
  } finally {
    for (const line of lines) out(line);
  }
}
