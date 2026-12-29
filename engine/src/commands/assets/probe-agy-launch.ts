import { closeSync, openSync, readSync, statSync } from "node:fs";

import { isExecutable } from "./probe-agy.ts";

/** ELF machine numbers of the CPUs this proof covers. */
const MACHINES = new Map([
  ["x64", 62],
  ["arm64", 183],
]);
const PT_INTERP = 3;

/** The interpreter an executable names: "" when it needs none, `undefined` when unproven. */
function interpreterOf(path: string, script: boolean): string | undefined {
  // Opening a pipe would block.
  if (!isExecutable(path) || !statSync(path).isFile()) return undefined;
  const fd = openSync(path, "r");
  const read = (length: number, at: number): Buffer => {
    const bytes = Buffer.alloc(length);
    return bytes.subarray(0, readSync(fd, bytes, 0, length, at));
  };
  try {
    // The kernel reads this much of an interpreter line.
    const head = read(256, 0);
    if (script && head.toString("latin1", 0, 2) === "#!") {
      const end = head.indexOf("\n");
      const line = end < 0 ? "" : head.toString("utf8", 2, end);
      return line
        .replaceAll("\t", " ")
        .split(" ")
        .find((word) => word !== "");
    }
    const native =
      head.length >= 64 &&
      head.toString("latin1", 0, 6) === "\u007fELF\u0002\u0001" &&
      [2, 3].includes(head.readUInt16LE(16)) &&
      head.readUInt16LE(18) === MACHINES.get(process.arch) &&
      head.readUInt16LE(54) === 56;
    if (!native) return undefined;
    const size = head.readUInt16LE(56) * 56;
    const table = read(size, Number(head.readBigUInt64LE(32)));
    if (size === 0 || table.length !== size) return undefined;
    for (let at = 0; at < size; at += 56) {
      if (table.readUInt32LE(at) !== PT_INTERP) continue;
      const length = Number(table.readBigUInt64LE(at + 32));
      if (length < 2 || length > 4096) return undefined;
      const name = read(length, Number(table.readBigUInt64LE(at + 8)));
      return name.length === length && name.indexOf(0) === length - 1
        ? name.toString("utf8", 0, length - 1)
        : undefined;
    }
    return "";
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether Linux certainly starts this program. Python tries the next `agy` on PATH when `execve`
 * fails, and Node hands a file without an interpreter line to a shell, so the two only agree here.
 */
export function certainlyStarts(path: string): boolean {
  if (process.platform !== "linux") return false;
  try {
    let next = interpreterOf(path, true);
    // A script's interpreter is a program, and a program's loader needs no further one.
    for (let depth = 0; next !== undefined && next !== ""; depth++) {
      if (depth === 2 || !next.startsWith("/")) return false;
      next = interpreterOf(next, false);
    }
    return next === "";
  } catch {
    return false;
  }
}
