// The one-line texts holds show for forge and adapter failures (`_single_line`, `_forge_message`,
// `_command_error`), and the guard that lets Python decide text its Unicode tables would decide.
import { pythonRegex } from "../../../parity/regex.ts";
import { Defer, pySplit } from "../../review/report-text.ts";
import {
  CalledProcessError,
  JsonDecodeError,
  PyOSError,
  PyUnicodeError,
  PyValueError,
  TimeoutExpired,
} from "./errors.ts";

/** A redaction hook such as `redact_secret_values`; it must not add astral characters. */
export type Redact = (text: string) => string;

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
function printable(char: string): boolean {
  const code = char.charCodeAt(0);
  if (code < 0x20 || unprintable(code)) return false;
  if (code < 0x7f || PRINTABLE.includes(char)) return true;
  throw new Defer("Python's Unicode tables decide whether this character is printable");
}

/** `text.isprintable()`. */
export function isPrintableText(text: string): boolean {
  let known = true;
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || unprintable(code)) return false;
    known &&= code < 0x7f || PRINTABLE.includes(char);
  }
  if (!known) throw new Defer("Python's Unicode tables decide whether this text is printable");
  return true;
}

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

/** `_forge_message`: escapes dropped, unprintables as spaces, spaces collapsed, 400 characters. */
export function forgeMessage(message: string | null, redact?: Redact): string {
  let shown = "";
  for (const char of (message ?? "").split(CSI).join("")) shown += printable(char) ? char : " ";
  shown = pySplit(shown).join(" ");
  return (redact ? redact(shown) : shown).slice(0, 400);
}

/** `_command_error`: the one-line reason a failed `program` run shows. */
export function commandError(exc: unknown, program = "gh", redact?: Redact): string {
  if (exc instanceof CalledProcessError)
    return forgeMessage(exc.stderr, redact) || `${program} exited ${exc.returncode}`;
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
