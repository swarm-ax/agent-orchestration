import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { deferNow } from "../selection/types.ts";

const READ_MAX = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A small JSON file read without ever blocking: opened non-blocking so a FIFO cannot hang the
 * open, and only a regular file below the size cap is read. Anything else, text Python's
 * `json.load` could judge differently, or invalid JSON defers; the descriptor is always closed.
 */
export function readJson(path: string): unknown {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return deferNow("input cannot be opened");
  }
  try {
    if (!fstatSync(fd).isFile()) return deferNow("input is not a regular file");
    const buffer = Buffer.alloc(READ_MAX + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    if (size > READ_MAX) return deferNow("input is too large");
    return JSON.parse(utf8.decode(buffer.subarray(0, size)));
  } catch {
    return deferNow("input is not plain UTF-8 JSON");
  } finally {
    closeSync(fd);
  }
}

/** True for `{"threads": []}` with no other key. */
export function isEmptyThreads(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  const only = entries.length === 1 ? entries[0] : undefined;
  return only?.[0] === "threads" && Array.isArray(only[1]) && only[1].length === 0;
}
