import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { markWrite } from "../../slice-router/wrote.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

const FLOCK_PATHS = ["/usr/bin/flock", "/bin/flock"];
const SHELL_PATH = "/bin/sh";
const MOVE_IF_ABSENT = '[ -e "$1" ] || [ -L "$1" ] || mv -f -- "$2" "$1" || exit 42';
const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
const RWX = constants.R_OK | constants.W_OK | constants.X_OK;
const WX = constants.W_OK | constants.X_OK;
const RW = constants.R_OK | constants.W_OK;

type Env = Readonly<Record<string, string | undefined>>;

const statUid = (path: string): { uid: number } | undefined => {
  const found = lstatSync(path, { throwIfNoEntry: false });
  return found === undefined ? undefined : { uid: found.uid };
};

export function checkFdOwner(
  fd: number,
  euid: number | undefined = process.geteuid?.(),
  fstat: (fd: number) => { isFile(): boolean; uid: number } = fstatSync,
): void {
  if (euid === undefined) return;
  const info = fstat(fd);
  if (!info.isFile()) return deferNow("ledger path is not a regular file");
  if (info.uid !== euid) return deferNow("ledger path is owned by another user");
}

function checkOpenedLedgerOwner(path: string, euid: number): void {
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return deferNow("ledger ownership is unreadable");
  }
  try {
    checkFdOwner(fd, euid);
  } finally {
    closeSync(fd);
  }
}

/** Defer hold writes when an existing ledger, gate index, or real parent directory is owned by another user. */
function assertOwnedForHold(
  paths: readonly string[],
  euid: number | undefined,
  stat: (path: string) => { uid: number } | undefined,
): void {
  if (euid === undefined) return;
  for (const path of paths) {
    let info: { uid: number } | undefined;
    try {
      info = stat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return deferNow("ledger ownership is unreadable");
    }
    if (info !== undefined && info.uid !== euid)
      return deferNow("ledger path is owned by another user");
  }
}

export function checkHoldOwnership(
  ledger: string,
  euid: number | undefined = process.geteuid?.(),
  stat: (path: string) => { uid: number } | undefined = statUid,
): void {
  const custom = stat !== statUid;
  const dir = custom ? dirname(ledger) : resolveLedgerDir(dirname(ledger)).realDir;
  const real = join(dir, basename(ledger));
  assertOwnedForHold([real, `${real}.gates.json`, dir], euid, stat);
  if (!custom && euid !== undefined) checkOpenedLedgerOwner(real, euid);
}

/** Python opens with O_CREAT. Leave sticky-directory restrictions to the kernel on that path. */
export function needsCreateCheck(path: string, uid: number): boolean {
  if (uid === process.geteuid?.()) return false;
  try {
    const mode = statSync(dirname(path)).mode;
    return (mode & 0o1000) !== 0 && (mode & 0o022) !== 0;
  } catch {
    return deferNow("ledger parent is unreadable");
  }
}

const allow = (path: string, mode: number): void => {
  try {
    accessSync(path, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") deferNow("ledger path is not writable");
  }
};

const canRun = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const isRegular = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

export function hostIdPath(env: Env): string {
  const [xdg, home] = [env.XDG_STATE_HOME ?? "", env.HOME ?? ""];
  const base = xdg === "" ? home : xdg;
  if (
    !isAbsolute(base) ||
    base.startsWith("//") ||
    base.includes("\0") ||
    base.includes("\ufffd") ||
    base.split("/").includes("..")
  )
    return deferNow("host id needs Python");
  const state = xdg === "" ? join(base, ".local", "state") : base;
  return join(state, "agent-orchestration", "host-id");
}

export function resolveLedgerDir(dir: string): { realDir: string; missing: boolean } {
  const tail: string[] = [];
  for (let cur = dir; ; cur = dirname(cur)) {
    if (!isAbsent(cur)) {
      let base = "";
      try {
        base = realpathSync(cur);
        if (!statSync(base).isDirectory()) deferNow("ledger folder is not a directory");
      } catch {
        return deferNow("ledger folder is missing or unreadable");
      }
      if (tail.length > 0) allow(base, WX);
      return { realDir: join(base, ...tail.reverse()), missing: tail.length > 0 };
    }
    if (dirname(cur) === cur) return deferNow("ledger folder is missing");
    tail.push(basename(cur));
  }
}

export function ensureDirs(dir: string, leafMode: number): void {
  const missing: string[] = [];
  for (let cur = dir; isAbsent(cur) && dirname(cur) !== cur; cur = dirname(cur)) missing.push(cur);
  for (let i = missing.length - 1; i >= 0; i--) {
    try {
      mkdirSync(missing[i] as string, i === 0 ? leafMode : 0o777);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (!statSync(dir).isDirectory()) throw new Error("directory path is not a directory");
}

export function prepareLedgerDir(real: string): void {
  const folder = dirname(real);
  if (!isAbsent(folder)) return;
  resolveLedgerDir(folder);
  markWrite(real);
  ensureDirs(folder, 0o777);
}

function flockWorks(flock: string): boolean {
  const res = spawnSync(flock, ["-h"], { stdio: "pipe", shell: false, timeout: 5_000 });
  if (res.error !== undefined) return false;
  const help = `${res.stdout.toString("utf8")}${res.stderr.toString("utf8")}`;
  return help.toLowerCase().includes("flock") && help.includes("x") && help.includes("n");
}

export function checkHostIdCreatable(path: string): string {
  const flock = canRun(SHELL_PATH) ? FLOCK_PATHS.find(canRun) : undefined;
  if (flock === undefined || !flockWorks(flock)) return deferNow("host id lock needs Python");
  const { realDir, missing } = resolveLedgerDir(dirname(path));
  if (!missing) allow(realDir, RWX);
  const lock = `${path}.lock`;
  if (!missing && !isAbsent(lock)) {
    if (!isRegular(lock)) return deferNow("host id lock needs Python");
    allow(lock, RW);
  }
  return flock;
}

export function moveHostIdLocked(flock: string, path: string, temp: string): boolean {
  const args = ["-x", "-n", `${path}.lock`, SHELL_PATH, "-c", MOVE_IF_ABSENT, "sh", path, temp];
  const end = Date.now() + 30_000;
  for (;;) {
    const res = spawnSync(flock, args, { stdio: "pipe", shell: false, timeout: 5_000 });
    if (res.error !== undefined) return false;
    if (res.status === 0) return true;
    if (res.status !== 1 || res.stderr.toString("utf8").trim() !== "") return false;
    if (Date.now() >= end) return false;
    Atomics.wait(SLEEPER, 0, 0, 20);
  }
}
