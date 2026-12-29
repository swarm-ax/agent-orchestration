// Node's `GhContext.probe` and `plain` (reviews r1 F2, r2 R2a, R2b, r3 R3a).
import * as fs from "node:fs";

import { openRegularFile } from "../../../regular-file.ts";
import type { Launch } from "./gh.ts";

const NATIVE_HEADERS = new Map([
  ["linux", ["\x7fELF"]],
  ["darwin", ["\xcf\xfa\xed\xfe", "\xca\xfe\xba\xbe"]],
]);

const at = (cwd: string, path: string): string => (path.startsWith("/") ? path : `${cwd}/${path}`);

/** The first 128 bytes of a file as latin1 (the smallest shebang buffer a kernel reads). */
function head(file: string): string {
  const bytes = Buffer.alloc(128);
  let fd: number | undefined;
  try {
    fd = openRegularFile(file);
    fs.readSync(fd, bytes);
    return bytes.toString("latin1");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** How `execve` treats `file`; a script runs only through the native interpreter it names. */
function sort(file: string, cwd: string, platform: string, script: boolean): Launch {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(file);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return code === "EACCES" ? "denied" : "unsure";
  }
  if (!stats.isFile()) return "denied";
  try {
    fs.accessSync(file, fs.constants.X_OK);
  } catch {
    return "denied";
  }
  const text = head(file);
  if ((NATIVE_HEADERS.get(platform) ?? []).some((magic) => text.startsWith(magic))) return "runs";
  const end = text.indexOf("\n");
  if (!script || !text.startsWith("#!") || end < 0) return "unsure";
  // The kernel skips spaces and tabs; the interpreter ends at a space, a tab or a NUL.
  const words = text.slice(2, end).replaceAll("\t", " ").replaceAll("\0", " ").split(" ");
  const name = words.find((word) => word !== "");
  if (name === undefined) return "unsure";
  return sort(at(cwd, name), cwd, platform, false) === "runs" ? "runs" : "unsure";
}

/** Sorts gh at `path` as `execve` does: from `cwd`, a link before `..`; any doubt is `unsure`. */
export const probeGh = (path: string, cwd: string, platform: string = process.platform): Launch =>
  sort(at(cwd, path), cwd, platform, true);

/** A regular file, not a link, that resolves outside /dev and /proc: gh reads it alike. */
export function plainFile(path: string, cwd: string): boolean {
  const file = at(cwd, path);
  try {
    const real = fs.realpathSync.native(file);
    return fs.lstatSync(file).isFile() && !real.startsWith("/dev/") && !real.startsWith("/proc/");
  } catch {
    return false;
  }
}
