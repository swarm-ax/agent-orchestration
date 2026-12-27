import { spawn } from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import { constants } from "node:os";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

// POSIX process-group supervisor for owned commands (W2-23 #11). The command runs as the
// leader of its own process group; cancellation goes to the whole group, escalates to SIGKILL
// after a grace period, and members left behind when the leader exits are terminated too.
// A SIGKILL sent to the supervisor itself cannot be forwarded: that is the one leak path.

const DEFAULT_GRACE_MS = 2000;
const MAX_GRACE_MS = 60_000;
const POLL_MS = 20;
const KILL_SETTLE_MS = 2000;

type SupervisedExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  cancelled: boolean;
  pid: number | null;
  error: string | null;
  errorCode?: string | undefined;
};

export type SuperviseOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: SpawnOptions["stdio"];
  graceMs?: number;
};

type SupervisedProcess = {
  pid: number | null;
  stdout: Readable | null;
  cancel: (signal?: NodeJS.Signals) => void;
  done: Promise<SupervisedExit>;
};

// Default 2000 ms; override per call (`graceMs`) or per host (`AO_SUPERVISOR_GRACE_MS`).
function resolveGraceMs(env: NodeJS.ProcessEnv, override?: number): number {
  const raw = override ?? Number(env.AO_SUPERVISOR_GRACE_MS ?? DEFAULT_GRACE_MS);
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_GRACE_MS;
  return Math.min(Math.floor(raw), MAX_GRACE_MS);
}

export function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitGroupGone(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (signalGroup(pgid, 0)) {
    if (Date.now() >= deadline) return false;
    await delay(POLL_MS);
  }
  return true;
}

// Terminates whatever is still in the group once the leader has exited: SIGTERM unless
// cancellation already sent one, then SIGKILL once `graceMs` (the time left) runs out.
async function drainGroup(pgid: number, graceMs: number, term: boolean): Promise<void> {
  if (term) signalGroup(pgid, "SIGTERM");
  if (await waitGroupGone(pgid, graceMs)) return;
  if (signalGroup(pgid, "SIGKILL")) await waitGroupGone(pgid, KILL_SETTLE_MS);
}

export function superviseCommand(
  command: string,
  args: readonly string[],
  options: SuperviseOptions = {},
): SupervisedProcess {
  const graceMs = resolveGraceMs(options.env ?? process.env, options.graceMs);
  const spawnOptions: SpawnOptions = {
    detached: true,
    stdio: options.stdio ?? "inherit",
    env: options.env ?? process.env,
  };
  if (options.cwd !== undefined) spawnOptions.cwd = options.cwd;
  const child = spawn(command, args, spawnOptions);
  const pid = child.pid ?? null;
  let cancelled = false;
  let exited = false;
  let killTimer: NodeJS.Timeout | undefined;
  let killAt = Number.POSITIVE_INFINITY;
  // After the leader exits only drainGroup signals, so a recycled pgid is never targeted later.
  const cancel = (signal: NodeJS.Signals = "SIGTERM") => {
    if (pid === null || exited) return;
    cancelled = true;
    signalGroup(pid, signal);
    killAt = Math.min(killAt, Date.now() + graceMs);
    killTimer ??= setTimeout(() => signalGroup(pid, "SIGKILL"), graceMs);
  };
  const done = new Promise<SupervisedExit>((resolve) => {
    child.once("error", (error) => {
      const errorCode = (error as NodeJS.ErrnoException).code;
      if (pid === null)
        resolve({ code: null, signal: null, cancelled, pid, error: error.message, errorCode });
    });
    child.once("exit", (code, signal) => {
      exited = true;
      clearTimeout(killTimer);
      if (pid === null) return;
      const left = cancelled ? Math.max(0, killAt - Date.now()) : graceMs;
      void drainGroup(pid, left, !cancelled).then(() =>
        resolve({ code, signal, cancelled, pid, error: null }),
      );
    });
  });
  return { pid, stdout: child.stdout, cancel, done };
}

// Shell convention: the child's code, 128 + signal number, or 127 when it never started.
export function exitStatus(result: SupervisedExit): number {
  if (result.code !== null) return result.code;
  if (result.signal !== null) return 128 + constants.signals[result.signal];
  return result.errorCode === "EACCES" ||
    result.errorCode === "EISDIR" ||
    result.errorCode === "ENOEXEC"
    ? 126
    : 127;
}
