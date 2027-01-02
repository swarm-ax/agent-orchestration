// The files land-check keeps beside the ledger and the receipt (Q21), with Python's path rules
// (`os.path.realpath`, `abspath`, `os.makedirs`, `os.unlink`, `core._atomic_text`) and errors.
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";

import { pyRepr } from "../../../core/policy-text.ts";
import { readRegularFile } from "../../../regular-file.ts";
import { foreseeing, markWrite, recordOutput } from "../../../slice-router/wrote.ts";
import { Defer } from "../../review/report-text.ts";
import { expandUser as sharedExpandUser, pyJoin, pyNormpath } from "../../shared/paths.ts";
import { PyOSError } from "./errors.ts";
import { decode } from "./gh.ts";
import type { Clock } from "./gh.ts";
import { pyJsonLoads } from "./py-json.ts";
import type { PyJson } from "./py-json.ts";

export { pyJoin, pyNormpath, sharedExpandUser };

export interface StateFiles {
  /** `core._read_json`: `PyOSError`, or a `PyValueError` for bad UTF-8 or JSON. */
  readJson(path: string): PyJson;
  /** `core._atomic_text(path, text, mode=0o600, transient=not kept)`: a private temp file beside it,
   * then a replace. A keyed call's receipt needs a `kept` file to be there at a later replay. */
  atomicText(path: string, text: string, kept?: boolean): void;
  /** `os.unlink`. */
  unlink(path: string): void;
  /** `os.path.exists`: links followed, any error false. */
  exists(path: string): boolean;
  realpath(path: string): string;
  abspath(path: string): string;
  /** `os.makedirs(directory, exist_ok=True)`. */
  makedirs(directory: string): void;
}

/**
 * `lock` waits as `bounded_file_lock` without a deadline: a `.lock.sqlite` path retries
 * `core._sqlite_lock(blocking=False)` with a short backoff, any other path takes
 * `core._file_lock`. `tryLock` is one non-blocking attempt. For a `.lock.sqlite` path both raise
 * `LandingLockUnusable` with its message when the file cannot be opened or locked. Production:
 * `nodeLocks` (node-locks.ts).
 */
export interface Locks {
  lock<T>(path: string, work: () => T): T;
  tryLock<T>(path: string, work: () => T): { readonly value: T } | undefined;
}

export interface SleepClock extends Clock {
  sleep(seconds: number): void;
}

/** `TimeoutError`, `FileNotFoundError` and `FileExistsError`: the `OSError`s callers catch. */
export class PyTimeoutError extends PyOSError {}
export class PyFileNotFoundError extends PyOSError {}
export class PyFileExistsError extends PyOSError {}

// The strerror texts of the errors the tests meet; any other errno defers to Python.
const STRERROR: Readonly<Record<string, string>> = {
  EACCES: "Permission denied",
  EEXIST: "File exists",
  EISDIR: "Is a directory",
  ELOOP: "Too many levels of symbolic links",
  ENAMETOOLONG: "File name too long",
  ENOENT: "No such file or directory",
  ENOTDIR: "Not a directory",
};

/** The `OSError` Python raises for a failed call on `path`: `[Errno N] text: 'path'`, and
 * ` -> 'target'` for a call on two paths. */
function osError(error: unknown, path: string, target?: string): PyOSError {
  const failure = error as NodeJS.ErrnoException;
  const code = failure.code ?? "";
  const text = STRERROR[code];
  if (text === undefined || failure.errno === undefined)
    throw new Defer(`Python names ${code || "this OS error"}`);
  const Kind =
    code === "ENOENT" ? PyFileNotFoundError : code === "EEXIST" ? PyFileExistsError : PyOSError;
  const to = target === undefined ? "" : ` -> ${pyRepr(target)}`;
  return new Kind(`[Errno ${-failure.errno}] ${text}: ${pyRepr(path)}${to}`);
}

/** `work`, with a failure as the `OSError` Python raises for the same call. */
function fsCall<T>(work: () => T, path: string, target?: string): T {
  try {
    return work();
  } catch (error) {
    throw osError(error, path, target);
  }
}

/** A path the OS gave as bytes; Python spells bytes that are not UTF-8 with surrogateescape. */
function utf8(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Defer("a path is not UTF-8");
  return text;
}

/** `posixpath.split`. */
export function pySplit(path: string): [string, string] {
  const at = path.lastIndexOf("/") + 1;
  let head = path.slice(0, at);
  if (head !== "/".repeat(head.length)) while (head.endsWith("/")) head = head.slice(0, -1);
  return [head, path.slice(at)];
}

/** `lock_file_path`: `name` in the real `directory`, or in its nearest ancestor where SQLite can
 * open it (504 bytes: 512 less `-journal`). */
export function lockFilePath(directory: string, name: string): string {
  let parent = directory;
  while (Buffer.byteLength(pyJoin(parent, name)) > 504) parent = pySplit(parent)[0];
  return pyJoin(parent, name);
}

/** `reviews_lock_path` of a ledger whose real path is `real`: `<real>.reviews.lock.sqlite`, or
 * `reviews.<sha256(real)>.lock.sqlite` by `lockFilePath` when the path passes 504 bytes or the
 * name with `-journal` passes 255. */
export function reviewsLockPath(real: string): string {
  const lock = `${real}.reviews.lock.sqlite`;
  if (Buffer.byteLength(lock) <= 504 && Buffer.byteLength(pySplit(lock)[1]) <= 255 - 8) return lock;
  const name = `reviews.${createHash("sha256").update(real, "utf8").digest("hex")}.lock.sqlite`;
  return lockFilePath(pySplit(real)[0], name);
}

/** `_gate_lock_path` of a gate index at `index`: `<index>.lock.sqlite`, or `gates.<sha256(index)>.lock.sqlite`
 * by `lockFilePath` when the path passes 504 bytes or the name with `-journal` passes 255. */
export function gatesLockPath(index: string): string {
  const lock = `${index}.lock.sqlite`;
  if (Buffer.byteLength(lock) <= 504 && Buffer.byteLength(pySplit(lock)[1]) <= 255 - 8) return lock;
  const name = `gates.${createHash("sha256").update(index, "utf8").digest("hex")}.lock.sqlite`;
  return lockFilePath(pySplit(index)[0], name);
}

/** The symlink `path` points to, or undefined for anything else, as Python's non-strict lstat. */
function linkTarget(path: string): string | undefined {
  let target: Buffer;
  try {
    if (!fs.lstatSync(path).isSymbolicLink()) return undefined;
    target = fs.readlinkSync(path, { encoding: "buffer" });
  } catch {
    return undefined;
  }
  return utf8(target);
}

/** Writes a private file beside `path`; only `replace`, called inside `commit`, moves it there. */
export type StageText = (
  path: string,
  text: string,
  commit: (replace: () => void) => void,
  kept?: boolean,
) => void;

/** The state files of a process whose current directory is `cwd`. */
export function nodeStateFiles(cwd: string = process.cwd()): StateFiles & { stageText: StageText } {
  // `os.getcwd()` is the kernel's resolved directory (links followed before `..`), so both
  // `abspath` and `realpath` start from it.
  const base = utf8(fs.realpathSync.native(cwd, { encoding: "buffer" }));
  const at = (path: string) => (path === "" || path.startsWith("/") ? path : `${base}/${path}`);
  const abspath = (path: string) => pyNormpath(pyJoin(base, path));
  const isDir = (path: string) => {
    try {
      return fs.statSync(at(path)).isDirectory();
    } catch {
      return false;
    }
  };
  // posixpath.realpath (3.13+, non-strict): a resolved link is cached; an unresolved one is a loop.
  const realpath = (path: string): string => {
    const rest: (string | { readonly link: string })[] = [];
    for (const part of path.split("/").reverse()) rest.push(part);
    let resolved = path.startsWith("/") ? "/" : base;
    const seen = new Map<string, string | null>();
    for (let name = rest.pop(); name !== undefined; name = rest.pop()) {
      if (typeof name !== "string") seen.set(name.link, resolved);
      else if (name === "..") resolved = resolved.slice(0, resolved.lastIndexOf("/")) || "/";
      else if (name !== "" && name !== ".") {
        const next = resolved === "/" ? `/${name}` : `${resolved}/${name}`;
        const target = linkTarget(next);
        const cached = seen.get(next);
        if (target === undefined) resolved = next;
        else if (cached === null)
          throw new Defer("Python versions resolve a symlink loop differently");
        else if (cached !== undefined) resolved = cached;
        else {
          if (target.startsWith("/")) resolved = "/";
          seen.set(next, null);
          rest.push({ link: next }, ...target.split("/").reverse());
        }
      }
    }
    return resolved;
  };
  const makedirs = (name: string): void => {
    if (foreseeing()) return;
    let [head, tail] = pySplit(name);
    if (tail === "") [head, tail] = pySplit(head);
    if (head !== "" && tail !== "" && !fs.existsSync(at(head))) {
      try {
        makedirs(head);
      } catch (error) {
        if (!(error instanceof PyFileExistsError)) throw error;
      }
      if (tail === ".") return;
    }
    try {
      fs.mkdirSync(at(name));
    } catch (error) {
      if (!isDir(name)) throw osError(error, name);
    }
  };
  const stageText: StageText = (path, text, commit, kept = false) => {
    if (foreseeing()) return commit(() => undefined);
    const temp = pyJoin(pySplit(abspath(path))[0], `.orch-${randomBytes(6).toString("hex")}`);
    const fd = fsCall(() => fs.openSync(temp, "wx", 0o600), temp);
    try {
      try {
        fsCall(() => fs.writeFileSync(fd, text), temp);
      } finally {
        fs.closeSync(fd);
      }
      fsCall(() => fs.chmodSync(temp, 0o600), temp);
      const replace = () => {
        markWrite(at(path));
        fsCall(() => fs.renameSync(temp, at(path)), temp, path);
        // Python names a file once it is in place: none that failed, and none that it removes.
        recordOutput(abspath(path), !kept);
      };
      commit(replace);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  };
  return {
    readJson: (path) => pyJsonLoads(decode(fsCall(() => readRegularFile(at(path)), path))),
    stageText,
    atomicText: (path, text, kept) => stageText(path, text, (replace) => replace(), kept),
    unlink: (path) => {
      if (foreseeing()) return;
      markWrite(at(path));
      return fsCall(() => fs.unlinkSync(at(path)), path);
    },
    exists: (path) => fs.existsSync(at(path)),
    realpath,
    abspath,
    makedirs,
  };
}

/** `bounded_file_lock`: the plain lock without a deadline, else a try every 50 ms until it passes. */
export function boundedLock<T>(
  locks: Locks,
  clock: SleepClock,
  path: string,
  deadline: number | undefined,
  work: () => T,
): T {
  if (deadline === undefined) return locks.lock(path, work);
  for (;;) {
    const held = locks.tryLock(path, work);
    if (held !== undefined) return held.value;
    const remaining = deadline - clock.monotonic();
    if (remaining <= 0)
      throw new PyTimeoutError("wait-checks budget expired while waiting for lock");
    clock.sleep(Math.min(0.05, remaining));
  }
}
