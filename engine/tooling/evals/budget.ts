import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { record } from "../../src/contracts.ts";

const defaultMonthlyTrials = 600;

export function monthlyTrials(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AO_EVALS_MONTHLY_TRIALS ?? "";
  const value = raw === "" ? defaultMonthlyTrials : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000)
    throw new Error(
      "action: set AO_EVALS_MONTHLY_TRIALS to an integer from 0 to 1000000, or unset it",
    );
  return value;
}

export function budgetFile(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.XDG_STATE_HOME ?? "";
  const state = configured === "" ? join(homedir(), ".local/state") : configured;
  return join(state, "agent-orchestration/evals/budget.json");
}

function digits(text: string, length: number): boolean {
  if (text.length !== length) return false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function validMonth(month: string): boolean {
  const [year = "", number = "", extra] = month.split("-");
  return (
    extra === undefined &&
    digits(year, 4) &&
    digits(number, 2) &&
    Number(number) >= 1 &&
    Number(number) <= 12
  );
}

function used(path: string, month: string): number {
  if (!existsSync(path)) return 0;
  try {
    const stored: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      !record(stored) ||
      typeof stored.month !== "string" ||
      !validMonth(stored.month) ||
      !Number.isSafeInteger(stored.used) ||
      (stored.used as number) < 0
    )
      throw new Error("shape");
    return stored.month === month ? (stored.used as number) : 0;
  } catch {
    throw new Error(`action: ${path} is not a trial budget file; fix or delete it`);
  }
}

function locked<T>(path: string, patienceMs: number, work: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  const deadline = Date.now() + patienceMs;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline)
        throw new Error(
          `action: another eval run holds ${lock}; wait for it, or delete that directory if no eval run is active`,
        );
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function reserve(
  path: string,
  trials: number,
  cap: number,
  now: Date | (() => Date) = () => new Date(),
  patienceMs = 5000,
): number {
  // The month is read once the lock is held: a reservation that waited across midnight UTC must
  // count against the new month, not overwrite its counter with the old one.
  return locked(path, patienceMs, () =>
    commit(path, trials, cap, typeof now === "function" ? now() : now),
  );
}

function commit(path: string, trials: number, cap: number, now: Date): number {
  const month = now.toISOString().slice(0, 7);
  const before = used(path, month);
  if (cap === 0 || before + trials > cap)
    throw new Error(
      `action: ${before} of ${cap} trials are used for ${month}; lower --k or the scenario set, or raise AO_EVALS_MONTHLY_TRIALS`,
    );
  const staged = `${path}.${randomUUID()}.tmp`;
  const handle = openSync(staged, "wx");
  try {
    try {
      writeFileSync(handle, JSON.stringify({ month, used: before + trials }));
    } finally {
      closeSync(handle);
    }
    renameSync(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
  return before + trials;
}
