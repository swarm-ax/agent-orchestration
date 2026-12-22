import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { hostId } from "../ledger/store.ts";
import { deferNow } from "../selection/types.ts";
import type { Env } from "./turn-files.ts";
import { findPython, runPython, type Python } from "./turn-python.ts";

const { O_APPEND, O_CREAT, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_RDWR, O_WRONLY } =
  fs.constants;
// Python takes `fcntl.flock` on `<ledger>.lock` (orch_ledger._file_lock); the helper locks the open
// file description it inherits as stdin, so the lock outlives the helper and ends with our fd.
const FLOCK = "import fcntl; fcntl.flock(0, fcntl.LOCK_EX)";
const MAX_BYTES = 1 << 20;
const MAX_LINES = 5000;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const SKILL = new URL("../../../../skills/agent-orchestration/SKILL.md", import.meta.url);
const VERSION = pythonRegex(String.raw`^ {2}version: *"([0-9]+\.[0-9]+\.[0-9]+)"\s*\Z`);

/** A failure after the first byte was attempted: the row may exist, so it never becomes a defer. */
export class UsageWriteFailed extends Error {}

const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function closeQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // The descriptor is gone either way; a row that was written is already on disk.
  }
}

/** One open decides everything: a link, FIFO, device or directory defers; only ENOENT is absent. */
function openPlain(path: string, flags: number, mode = 0): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(path, flags | O_NOFOLLOW | O_NONBLOCK, mode);
  } catch (error) {
    return errno(error) === "ENOENT"
      ? undefined
      : deferNow("a ledger path is a link or unreadable");
  }
  let plain = false;
  try {
    plain = fs.fstatSync(fd).isFile();
  } finally {
    if (!plain) closeQuietly(fd);
  }
  return plain ? fd : deferNow("a ledger path is not a plain file");
}

/** The bytes of a plain file, `undefined` when it is absent; anything else defers. */
export function readPlain(path: string): Buffer | undefined {
  const fd = openPlain(path, O_RDONLY);
  if (fd === undefined) return undefined;
  try {
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    for (let count = 1; count > 0 && size <= MAX_BYTES; size += count)
      count = fs.readSync(fd, buffer, size, MAX_BYTES + 1 - size, null);
    return size > MAX_BYTES
      ? deferNow("a file is too large to read here")
      : buffer.subarray(0, size);
  } finally {
    closeQuietly(fd);
  }
}

/** `os.getcwd()`: the physical working directory, which `abspath` and `realpath` start from. */
export function physical(path: string): string {
  try {
    return fs.realpathSync(path);
  } catch {
    return deferNow("the working directory is unreadable");
  }
}

/** `installed_skill_version`: the `version` line of the SKILL.md front matter next to this checkout. */
export function skillVersion(): string {
  let text = "";
  try {
    text = fs.readFileSync(SKILL, "utf8");
  } catch {
    return deferNow("skill version needs Python");
  }
  const [first, ...lines] = text.split("\n");
  for (const line of first?.trim() === "---" ? lines : []) {
    if (line.trim() === "---") break;
    const found = VERSION.exec(line)?.[1];
    if (found !== undefined) return found;
  }
  return deferNow("skill version needs Python");
}

/** `os.listdir(plans)`: absent is quiet; a plan or snapshot file would attribute threads. */
export function requireQuietPlans(dir: string): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (errno(error) !== "ENOENT") deferNow("the plans directory is unreadable");
  }
  const plan = (name: string): boolean =>
    (name.endsWith(".md") && !name.endsWith(".log.md")) || name.endsWith(".threads.json");
  if (names.some(plan)) deferNow("plan files attribute threads");
}

function isRecorded(line: string, key: string): boolean {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    if (line.includes(key) || line.includes("\\")) deferNow("a ledger row needs Python");
    return false;
  }
  if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
  const { event, run_key: runKey } = row as Record<string, unknown>;
  return event === "usage" && runKey === key;
}

/**
 * What Python's `append_usage` looks at before it decides: is this `run_key` already a usage row?
 * Only a plain, small, newline-terminated UTF-8 ledger is read the way Python reads it.
 */
function scan(path: string, key: string): { found: boolean; fresh: boolean } {
  const bytes = readPlain(path);
  if (bytes === undefined || bytes.length === 0) return { found: false, fresh: true };
  if (bytes[bytes.length - 1] !== 0x0a) return deferNow("the ledger ends in a partial row");
  let text = "";
  try {
    text = utf8.decode(bytes);
  } catch {
    return deferNow("the ledger is not UTF-8");
  }
  const lines = text.split("\n");
  if (text.includes("\r") || lines.length > MAX_LINES) return deferNow("the ledger needs Python");
  return { found: lines.some((line) => isRecorded(line, key)), fresh: false };
}

/** The ledger path Python's store uses (`realpath`), when the directory holds no other layout. */
function resolveLedger(ledger: string): string {
  const name = basename(ledger);
  if (name === "" || name === "." || name === "..") return deferNow("ledger name needs Python");
  let folder = "";
  let names: string[] = [];
  try {
    folder = fs.realpathSync(dirname(ledger));
    names = fs.readdirSync(folder);
  } catch {
    return deferNow("the ledger directory is missing or unreadable");
  }
  if (names.some((entry) => entry.startsWith(`${name}.`) && entry !== `${name}.lock`))
    return deferNow("split, ordered or rotated ledger");
  return join(folder, name);
}

/** `_file_lock`: take the lock, and start over when the lock file was replaced while we waited. */
function lockFile(path: string, python: Python): number {
  for (;;) {
    const fd = openPlain(path, O_RDWR | O_APPEND | O_CREAT, 0o666) ?? deferNow("lock vanished");
    let kept = false;
    try {
      if (!runPython(python, FLOCK, fd)) deferNow("flock failed");
      const current = openPlain(path, O_RDONLY);
      if (current !== undefined) {
        try {
          const [mine, theirs] = [fs.fstatSync(fd), fs.fstatSync(current)];
          kept = mine.dev === theirs.dev && mine.ino === theirs.ino;
        } finally {
          closeQuietly(current);
        }
      }
      if (kept) return fd;
    } finally {
      if (!kept) closeQuietly(fd);
    }
  }
}

function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  for (let done = 0; done < bytes.length;) {
    const count = fs.writeSync(fd, bytes, done, bytes.length - done);
    if (count <= 0) throw Object.assign(new Error("short write"), { code: "short write" });
    done += count;
  }
}

/** The row goes in with one append; from the first write on every failure is final and loud. */
function appendRow(path: string, line: string, fresh: boolean): void {
  const fd =
    openPlain(path, O_WRONLY | O_APPEND | O_CREAT, 0o666) ?? deferNow("directory vanished");
  try {
    writeAll(fd, line);
    fs.fsyncSync(fd);
    if (fresh) {
      const folder = fs.openSync(dirname(path), O_RDONLY | O_DIRECTORY);
      try {
        fs.fsyncSync(folder);
      } finally {
        closeQuietly(folder);
      }
    }
  } catch (error) {
    throw new UsageWriteFailed(errno(error) ?? "unknown");
  } finally {
    closeQuietly(fd);
  }
}

/**
 * Appends one usage row unless its `run_key` is already recorded; `true` when it was written.
 * Everything that may defer happens before the lock file exists: the layout, the host identity and
 * the absolute `python3` that holds the lock. The ledger is then read again under the lock.
 */
export function appendUsage(
  ledger: string,
  env: Env,
  key: string,
  makeLine: (host: string) => string,
): boolean {
  const real = resolveLedger(ledger);
  const host = hostId(env);
  const python = findPython(env);
  if (python === undefined || !runPython(python, "import fcntl", "ignore"))
    deferNow("python3 with flock is not available");
  const line = makeLine(host);
  scan(real, key);
  const writable = openPlain(real, O_WRONLY | O_APPEND);
  if (writable !== undefined) closeQuietly(writable);
  const lock = lockFile(`${real}.lock`, python);
  try {
    const seen = scan(real, key);
    if (seen.found) return false;
    appendRow(real, line, seen.fresh);
    return true;
  } finally {
    closeQuietly(lock);
  }
}
