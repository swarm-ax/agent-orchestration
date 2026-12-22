import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

/** `DECISION_BYTES` in orch_ledger.py: a larger active ledger rotates, which only Python does. */
const ROTATE_BYTES = 2 * 1024 * 1024;
const ID = pythonRegex(String.raw`^[A-Za-z0-9._-]{1,128}\Z`);
const WRITABLE = constants.R_OK | constants.W_OK;

/** Python writers take `flock(2)`; either helper locks the descriptor it inherits as stdin. */
const LOCKERS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["flock", ["-x", "0"]],
  ["python3", ["-I", "-S", "-c", "import fcntl; fcntl.flock(0, fcntl.LOCK_EX)"]],
];

/** The host identity Python stamps on every row; the first write on a host creates it, so defer. */
export function hostId(env: Readonly<Record<string, string | undefined>>): string {
  const forced = env.AO_HOST_ID ?? "";
  if (forced !== "") return ID.test(forced) ? forced : deferNow("host id needs Python");
  const xdg = env.XDG_STATE_HOME ?? "";
  const home = env.HOME ?? "";
  const state = xdg === "" ? (home === "" ? "" : join(home, ".local", "state")) : xdg;
  const path = join(state, "agent-orchestration", "host-id");
  if (!isAbsolute(state) || isAbsent(path)) return deferNow("host id is created by Python");
  const text = textOf(readBounded(path, 256), 256);
  const value = text?.endsWith("\n") === true ? text.slice(0, -1) : text;
  return value !== undefined && ID.test(value) ? value : deferNow("host id needs Python");
}

function exists(path: string): boolean {
  if (isAbsent(path)) return false;
  if (!lstatSync(path).isFile()) deferNow("ledger path is not a regular file");
  return true;
}

function allow(path: string, mode: number): void {
  try {
    accessSync(path, mode);
  } catch {
    deferNow("ledger path is not writable");
  }
}

/** Layouts and sizes that need the rotation, `.order` and usage-stream logic of Python. */
function plainLayout(real: string): void {
  if (!isAbsent(real + ".order") || !isAbsent(real + ".usage.jsonl"))
    deferNow("split or ordered ledger");
  if ((statSync(real, { throwIfNoEntry: false })?.size ?? 0) >= ROTATE_BYTES)
    deferNow("ledger needs rotation");
}

/** Everything Python reads before its first write; any surprise defers while nothing is written. */
export function ledgerPath(ledger: string): string {
  const folder = realpathSync(dirname(ledger));
  const real = join(folder, basename(ledger));
  const found = exists(real);
  plainLayout(real);
  if (found) allow(real, WRITABLE);
  if (exists(real + ".lock")) allow(real + ".lock", WRITABLE);
  else allow(folder, constants.W_OK | constants.X_OK);
  return real;
}

function lockDescriptor(fd: number): void {
  for (const [file, args] of LOCKERS) {
    const result = spawnSync(file, args, { stdio: [fd, "ignore", "ignore"] });
    if (result.error === undefined) {
      if (result.status === 0) return;
      throw new Error("lock helper failed");
    }
    if ((result.error as NodeJS.ErrnoException).code !== "ENOENT") throw result.error;
  }
  throw new Error("no flock helper");
}

/** `_file_lock`: lock, then retry when the lock file was replaced while this writer waited. */
function lockFile(path: string): number {
  for (;;) {
    const fd = openSync(path, "a+");
    let held = false;
    try {
      lockDescriptor(fd);
      const current = statSync(path, { throwIfNoEntry: false });
      const opened = fstatSync(fd);
      held = current?.ino === opened.ino && current.dev === opened.dev;
      if (held) return fd;
    } finally {
      if (!held) closeSync(fd);
    }
  }
}

function syncDirectory(folder: string): void {
  const fd = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The row written under the writers' lock; the open descriptor outlives the lock for the sync. */
function appendLocked(real: string, line: string): number {
  const lock = lockFile(real + ".lock");
  let fd = -1;
  try {
    plainLayout(real);
    fd = openSync(real, "a+");
    const size = fstatSync(fd).size;
    const last = Buffer.alloc(1);
    const broken = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    const bytes = Buffer.from((broken ? "\n" : "") + line);
    for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at);
    return fd;
  } catch (error) {
    if (fd >= 0) closeSync(fd);
    throw error;
  } finally {
    closeSync(lock);
  }
}

/**
 * One row appended as `_ledger_writer` does under the writers' lock: a missing newline from an
 * interrupted append is repaired first. `durable` adds the fsync Python's direct path leaves out.
 * It runs after the lock is released, so concurrent writers share the journal commit while each
 * still returns only once its own row is on stable storage.
 */
export function appendLine(real: string, line: string, durable: boolean): void {
  const created = isAbsent(real);
  const fd = appendLocked(real, line);
  try {
    if (!durable) return;
    fsyncSync(fd);
    if (created) syncDirectory(dirname(real));
  } finally {
    closeSync(fd);
  }
}
