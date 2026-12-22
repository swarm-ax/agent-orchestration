// The Node probe behind `GhContext.probe` (review r1 F2): how `execve` treats gh at one PATH
// candidate, read from the file's type, mode and first bytes. It reads the file system, so it sits
// apart from the transport, which tests drive with fakes.
import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import { resolve } from "node:path";

import type { Launch } from "./gh.ts";

// The first bytes of a program the kernel runs itself: a script, or the platform's own binary.
const NATIVE = new Map([
  ["linux", ["7f454c46"]],
  ["darwin", ["cffaedfe", "cafebabe"]],
]);

const errno = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

/** The first four bytes of a file in hex; empty when it cannot be read. */
function head(file: string): string {
  const bytes = Buffer.alloc(4);
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    readSync(fd, bytes, 0, 4, 0);
    return bytes.toString("hex");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Sorts gh at `path` (relative to `cwd`) as `execve` treats it; any doubt is `unsure`. */
export function probeGh(path: string, cwd: string, platform: string = process.platform): Launch {
  const file = resolve(cwd, path);
  let stats: Stats;
  try {
    stats = statSync(file);
  } catch (error) {
    const code = errno(error);
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return code === "EACCES" ? "denied" : "unsure";
  }
  if (!stats.isFile()) return "denied";
  try {
    accessSync(file, constants.X_OK);
  } catch {
    return "denied";
  }
  const hex = head(file);
  return ["2321", ...(NATIVE.get(platform) ?? [])].some((magic) => hex.startsWith(magic))
    ? "runs"
    : "unsure";
}
