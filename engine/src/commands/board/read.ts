import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";

const READ_MAX = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const exactInteger = pythonRegex(String.raw`^-?[0-9]{1,15}$`);

const NUMBER_CHARS = "0123456789+-.eE";
const MAX_DEPTH = 100;

export type RawState = { exists: boolean; bytes: Buffer; text: string };

/**
 * Python tells `1` from `1.0`, and keeps big integers exact, so a number token that is not a plain
 * integer of up to 15 digits defers, and so does an input nested deeper than Python reads
 * comfortably. The tokens are read off the text (outside strings): scriptc cannot lower a
 * `JSON.parse` reviver, whose context carries the token.
 */
function exactNumbers(text: string): void {
  let depth = 0;
  for (let at = 0, quoted = false; at < text.length; at++) {
    const char = text.charAt(at);
    if (quoted) {
      if (char === "\\") at++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "[" || char === "{") {
      depth++;
      if (depth > MAX_DEPTH) deferNow("input is nested too deeply");
    } else if (char === "]" || char === "}") depth--;
    else if (char === "-" || (char >= "0" && char <= "9")) {
      let end = at + 1;
      while (end < text.length && NUMBER_CHARS.includes(text.charAt(end))) end++;
      if (!exactInteger.test(text.slice(at, end))) deferNow("number form needs Python");
      at = end - 1;
    }
  }
}

/**
 * A small input file read without ever blocking or following a link: opened non-blocking and
 * no-follow so a FIFO cannot hang the open and a swapped link is refused, and only a regular file
 * below the size cap is read. The descriptor is always closed.
 */
export function readState(path: string, missing?: string): RawState {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if (missing !== undefined && (error as NodeJS.ErrnoException).code === "ENOENT")
      return { exists: false, bytes: Buffer.alloc(0), text: missing };
    return deferNow("input cannot be opened");
  }
  try {
    if (!fstatSync(fd).isFile()) return deferNow("input is not a regular file");
    const buffer = Buffer.alloc(READ_MAX + 1);
    let size = 0;
    for (let got = 1; got > 0 && size < buffer.length; size += got)
      got = readSync(fd, buffer, size, buffer.length - size, size);
    if (size > READ_MAX) return deferNow("input is too large");
    const bytes = buffer.subarray(0, size);
    return { exists: true, bytes: Buffer.from(bytes), text: utf8.decode(bytes) };
  } catch (error) {
    if (error instanceof TypeError || (error as NodeJS.ErrnoException).code !== undefined)
      return deferNow("input is not readable UTF-8");
    throw error;
  } finally {
    closeSync(fd);
  }
}

/** Same file read as `readState`, returning only the decoded UTF-8 text. */
export function readText(path: string, missing?: string): string {
  return readState(path, missing).text;
}

/** Plain UTF-8 JSON parsed with the same exact-integer and nesting guards as `readJson`. */
export function parseJson(
  text: string,
  syntax: (text: string) => undefined = () => deferNow("input is not plain JSON"),
): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return syntax(text);
    throw error;
  }
  exactNumbers(text);
  return parsed;
}

/**
 * Plain UTF-8 JSON that Python's `json.load` would read the same way; anything else defers. A
 * file that is not there reads as the `missing` text, decided by the open itself.
 */
export function readJson(path: string, missing?: string): unknown {
  return parseJson(readState(path, missing).text);
}
