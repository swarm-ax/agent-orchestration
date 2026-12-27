import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { pythonRegex } from "./parity/regex.ts";

const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const inputTooLarge = "Input exceeds the 32 MiB limit";
export function readBounded(fd: number): string {
  const chunk = new Uint8Array(64 * 1024);
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const parts: string[] = [];
  let remaining = MAX_INPUT_BYTES;
  let length: number;
  do {
    length = readSync(fd, chunk, 0, Math.min(chunk.length, remaining + 1), null);
    if (length === 0) break;
    if (length > remaining) throw new Error(inputTooLarge);
    remaining -= length;
    parts.push(decoder.decode(chunk.subarray(0, length), { stream: true }));
  } while (length > 0);
  parts.push(decoder.decode());
  return parts.join("");
}

export function readFile(path: string, flag: string): string {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) throw new Error("Expected a regular file");
      if (info.size > MAX_INPUT_BYTES) throw new Error(inputTooLarge);
      return readBounded(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    throw new Error(`${flag}: use a readable regular file (${String(error)})`);
  }
}

export function integer<Flag extends string>(
  flag: Flag,
  value: string | undefined,
): Partial<Record<Flag, number>> {
  if (value === undefined) return {};
  const number = Number(value);
  if (!pythonRegex("^[0-9]+$").test(value) || !Number.isSafeInteger(number))
    throw new Error(
      `--${flag.split(pythonRegex("(?=[A-Z])")).join("-").toLowerCase()} expects a non-negative safe integer`,
    );
  const result: Partial<Record<Flag, number>> = {};
  result[flag] = number;
  return result;
}
