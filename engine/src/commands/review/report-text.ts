// Python text rules that review reports depend on: text-mode line iteration, str.split() and int().
// Values whose outcome would depend on the running Python's Unicode tables raise Defer instead.
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";

// io.TextIOWrapper decodes 8192 bytes at a time, so an invalid byte only stops the lines of its chunk.
const CHUNK = 8192;
const SPACES = pythonRegex(String.raw`\s+`);
const INTEGER = pythonRegex(String.raw`^[+-]?[0-9]+(?:_[0-9]+)*\Z`);

/** The caller must let Python decide this input. */
export class Defer extends Error {}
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

/** `int(text)`, or undefined for a ValueError; Unicode digits and values past 2**53 defer. */
export function pyInt(text: string): number | undefined {
  const value = strip(text);
  if (!isAscii(value)) throw new Defer("non-ASCII integer");
  if (!INTEGER.test(value)) return undefined;
  return safe(Number(value.replaceAll("_", "")));
}

export function safe(value: number): number {
  if (!Number.isSafeInteger(value)) throw new Defer("integer beyond 2**53");
  return value;
}

function nextBreak(text: string, from: number): number {
  const cr = text.indexOf("\r", from);
  const lf = text.indexOf("\n", from);
  return cr < 0 || (lf >= 0 && lf < cr) ? lf : cr;
}

/** The length of the line break at `at`, or 0 when a trailing "\r" may still start "\r\n". */
function breakLength(text: string, at: number, final: boolean): number {
  if (text[at] === "\n") return 1;
  if (at + 1 < text.length) return text[at + 1] === "\n" ? 2 : 1;
  return final ? 1 : 0;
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
  const at = stop - 2;
  const second = bytes[stop - 1] ?? 0;
  if (at < 0 || bytes[at] !== 0xed || second < 0xa0 || second > 0xbf) return 0;
  let lead = at - 1;
  while (lead >= 0 && at - lead < 4 && ((bytes[lead] ?? 0) & 0xc0) === 0x80) lead--;
  const length = lead < 0 ? 0 : sequenceLength(bytes[lead] ?? 0);
  return length === 0 || lead + length <= at ? 2 : 0;
}

/** Lines as iterating a file opened with encoding="utf-8" yields them (universal newlines). */
export function* textLines(bytes: Uint8Array): Generator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  let fed = 0;
  for (let start = 0; ; start += CHUNK) {
    const final = start >= bytes.length;
    const stop = Math.min(start + CHUNK, bytes.length);
    const until = final ? stop : stop - surrogateWait(bytes, stop);
    try {
      const chunk = bytes.subarray(fed, until);
      text += final ? decoder.decode(chunk) : decoder.decode(chunk, { stream: true });
    } catch {
      throw new Unreadable("invalid UTF-8");
    }
    fed = until;
    let from = 0;
    for (let at = nextBreak(text, from); at >= 0; at = nextBreak(text, from)) {
      const length = breakLength(text, at, final);
      if (length === 0) break;
      yield `${text.slice(from, at)}\n`;
      from = at + length;
    }
    text = text.slice(from);
    if (final) break;
  }
  if (text !== "") yield text;
}

/**
 * `os.path.expanduser` for `~` and `~/...` with HOME set; other spellings defer. Python also drops
 * trailing slashes from HOME, which names the same file.
 */
export function expandUser(path: string, home: string | undefined): string {
  if (!path.startsWith("~")) return path;
  if ((path.length > 1 && path[1] !== "/") || home === undefined)
    throw new Defer("expanduser needs the password database");
  return home + path.slice(1);
}
