// The files land-check keeps beside the ledger and the receipt (Q21), with Python's path rules
// (`os.path.realpath`, `abspath`, `os.makedirs`, `os.unlink`, `core._atomic_text`) and errors.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";

import { pyRepr } from "../../../core/policy-text.ts";
import { Defer } from "../../review/report-text.ts";
import { PyOSError } from "./errors.ts";
import { decode } from "./gh.ts";
import type { Clock } from "./gh.ts";
import { pyJsonLoads } from "./py-json.ts";
import type { PyJson } from "./py-json.ts";

export interface StateFiles {
  /** `core._read_json`: `PyOSError`, or a `PyValueError` for bad UTF-8 or JSON. */
  readJson(path: string): PyJson;
  /** `core._atomic_text(path, text, mode=0o600)`: a private temp file beside it, then a replace. */
  atomicText(path: string, text: string): void;
  /** `os.unlink`. */
  unlink(path: string): void;
  realpath(path: string): string;
  abspath(path: string): string;
  /** `os.makedirs(directory, exist_ok=True)`. */
  makedirs(directory: string): void;
}

/** `core._file_lock` (blocking) and one non-blocking attempt; no production lock yet (#617 B6g1). */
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

/** The `OSError` Python raises for a failed call on `path`: `[Errno N] text: 'path'`. */
function osError(error: unknown, path: string): PyOSError {
  const failure = error as NodeJS.ErrnoException;
  const code = failure.code ?? "";
  const text = STRERROR[code];
  if (text === undefined || failure.errno === undefined)
    throw new Defer(`Python names ${code || "this OS error"}`);
  const Kind =
    code === "ENOENT" ? PyFileNotFoundError : code === "EEXIST" ? PyFileExistsError : PyOSError;
  return new Kind(`[Errno ${-failure.errno}] ${text}: ${pyRepr(path)}`);
}

/** `posixpath.split`. */
export function pySplit(path: string): [string, string] {
  const at = path.lastIndexOf("/") + 1;
  let head = path.slice(0, at);
  if (head !== "/".repeat(head.length)) while (head.endsWith("/")) head = head.slice(0, -1);
  return [head, path.slice(at)];
}

/** `posixpath.join(a, b)`. */
export const pyJoin = (a: string, b: string): string =>
  b.startsWith("/") ? b : a === "" || a.endsWith("/") ? a + b : `${a}/${b}`;

/** `posixpath.normpath`: two leading slashes stay, `..` is lexical. */
export function pyNormpath(path: string): string {
  const lead =
    path.startsWith("//") && !path.startsWith("///") ? "//" : path.startsWith("/") ? "/" : "";
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== ".." || (lead === "" && (parts.length === 0 || parts.at(-1) === "..")))
      parts.push(part);
    else parts.pop();
  }
  return lead + parts.join("/") || ".";
}

/** The symlink `path` points to, or undefined for anything else, as Python's non-strict lstat. */
function linkTarget(path: string): string | undefined {
  try {
    return fs.lstatSync(path).isSymbolicLink() ? fs.readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
}

/** The state files of a process whose current directory is `cwd`. */
export function nodeStateFiles(cwd: string = process.cwd()): StateFiles {
  // `os.getcwd()` is symlink-free, so both `abspath` and `realpath` start from the resolved directory.
  const base = fs.realpathSync(cwd);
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
    const rest: (string | { readonly link: string })[] = path.split("/").reverse();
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
  return {
    readJson: (path) => {
      let bytes: Uint8Array;
      try {
        bytes = fs.readFileSync(at(path));
      } catch (error) {
        throw osError(error, path);
      }
      return pyJsonLoads(decode(bytes));
    },
    atomicText: (path, text) => {
      const temp = pyJoin(pySplit(abspath(path))[0], `.orch-${randomBytes(6).toString("hex")}`);
      let fd: number;
      try {
        fd = fs.openSync(temp, "wx", 0o600);
      } catch (error) {
        throw osError(error, temp);
      }
      try {
        fs.writeFileSync(fd, text);
        fs.closeSync(fd);
        fd = -1;
        fs.chmodSync(temp, 0o600);
        fs.renameSync(temp, at(path));
      } catch (error) {
        throw osError(error, temp);
      } finally {
        if (fd >= 0) fs.closeSync(fd);
        fs.rmSync(temp, { force: true });
      }
    },
    unlink: (path) => {
      try {
        fs.unlinkSync(at(path));
      } catch (error) {
        throw osError(error, path);
      }
    },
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
