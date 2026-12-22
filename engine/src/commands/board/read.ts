import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";

const READ_MAX = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const exactInteger = pythonRegex(String.raw`^-?[0-9]{1,15}$`);

/** Python tells `1` from `1.0`, and keeps big integers exact; a number token that differs defers. */
function exactNumbers(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value === "number" && !exactInteger.test(context?.source ?? ""))
    deferNow("number form needs Python");
  return value;
}

/**
 * A small input file read without ever blocking or following a link: opened non-blocking and
 * no-follow so a FIFO cannot hang the open and a swapped link is refused, and only a regular file
 * below the size cap is read. The descriptor is always closed.
 */
function readText(path: string, missing?: string): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if (missing !== undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return missing;
    return deferNow("input cannot be opened");
  }
  try {
    if (!fstatSync(fd).isFile()) return deferNow("input is not a regular file");
    const buffer = Buffer.alloc(READ_MAX + 1);
    let size = 0;
    for (let got = 1; got > 0 && size < buffer.length; size += got)
      got = readSync(fd, buffer, size, buffer.length - size, size);
    if (size > READ_MAX) return deferNow("input is too large");
    return utf8.decode(buffer.subarray(0, size));
  } catch (error) {
    if (error instanceof TypeError || (error as NodeJS.ErrnoException).code !== undefined)
      return deferNow("input is not readable UTF-8");
    throw error;
  } finally {
    closeSync(fd);
  }
}

/**
 * Plain UTF-8 JSON that Python's `json.load` would read the same way; anything else defers. A
 * file that is not there reads as the `missing` text, decided by the open itself.
 */
export function readJson(path: string, missing?: string): unknown {
  const text = readText(path, missing);
  try {
    return JSON.parse(text, exactNumbers);
  } catch (error) {
    if (error instanceof SyntaxError) return deferNow("input is not plain JSON");
    throw error;
  }
}
