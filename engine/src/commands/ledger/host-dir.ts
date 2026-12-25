import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { markWrite } from "../../slice-router/wrote.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

const FLOCK_PATHS = ["/usr/bin/flock", "/bin/flock"];
const SHELL_PATH = "/bin/sh";
const MOVE_IF_ABSENT = '[ -e "$1" ] || [ -L "$1" ] || mv -f -- "$2" "$1"';
const RWX = constants.R_OK | constants.W_OK | constants.X_OK;
const WX = constants.W_OK | constants.X_OK;
const RW = constants.R_OK | constants.W_OK;

type Env = Readonly<Record<string, string | undefined>>;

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
  const state = xdg === "" ? (home === "" ? "" : join(home, ".local", "state")) : xdg;
  return isAbsolute(state)
    ? join(state, "agent-orchestration", "host-id")
    : deferNow("host id needs Python");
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

export function checkHostIdCreatable(path: string): string {
  const flock = canRun(SHELL_PATH) ? FLOCK_PATHS.find(canRun) : undefined;
  if (flock === undefined) return deferNow("host id lock needs Python");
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
  const args = [
    "-x",
    "-w",
    "30",
    "--",
    `${path}.lock`,
    SHELL_PATH,
    "-c",
    MOVE_IF_ABSENT,
    "sh",
    path,
    temp,
  ];
  const res = spawnSync(flock, args, { stdio: "pipe", shell: false, timeout: 35_000 });
  return res.error === undefined && res.status === 0;
}
