// Best-effort atomic counters (lock-serialized) and safe regular-file config reads for `orch hook stop`.
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { readRegular } from "./plans.ts";
import { parseInstant } from "./text.ts";

const MAX_ASSETS_BYTES = 1024 * 1024;
const MAX_COUNTERS_BYTES = 64 * 1024;
const LOCK_WAIT_MS = 1000;
const LOCK_STALE_MS = 5000;
const SLEEPER = new Int32Array(new SharedArrayBuffer(4));

interface Counters {
  invocations: number;
  fast_exits: number;
  snapshot_failures: number;
  continuations_emitted: number;
  last_invocation_at: string | null;
}

export type HookOutcome = "fast_exit" | "snapshot_failure" | "continuation" | "quiet";

const emptyCounters = (): Counters => ({
  invocations: 0,
  fast_exits: 0,
  snapshot_failures: 0,
  continuations_emitted: 0,
  last_invocation_at: null,
});

export function readBytes(path: string): Uint8Array | undefined {
  try {
    // Follow symlinks (dotfiles configs), then read non-blocking as a capped regular file.
    const got = readRegular(realpathSync(path), MAX_ASSETS_BYTES);
    return "skip" in got ? undefined : new Uint8Array(got.bytes);
  } catch {
    return undefined;
  }
}

export function countersPath(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  const xdg = env.XDG_STATE_HOME;
  return join(
    xdg !== undefined && xdg !== "" ? xdg : join(home, ".local", "state"),
    "agent-orchestration",
    "hook-stop-counters.json",
  );
}

const safeCount = (v: unknown): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;

function readCounters(path: string): Counters {
  try {
    const got = readRegular(path, MAX_COUNTERS_BYTES);
    if ("skip" in got) return emptyCounters();
    const raw: unknown = JSON.parse(got.bytes.toString("utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyCounters();
    const row = raw as Record<string, unknown>;
    const stamp = row.last_invocation_at;
    return {
      invocations: safeCount(row.invocations),
      fast_exits: safeCount(row.fast_exits),
      snapshot_failures: safeCount(row.snapshot_failures),
      continuations_emitted: safeCount(row.continuations_emitted),
      last_invocation_at:
        typeof stamp === "string" && parseInstant(stamp) !== undefined ? stamp : null,
    };
  } catch {
    return emptyCounters();
  }
}

function writeCounters(path: string, counters: Counters): void {
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, JSON.stringify(counters) + "\n");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup; never affect hook output.
    }
  }
}

function acquireLock(lockPath: string): boolean {
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lockPath, flags, 0o600));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      try {
        const info = lstatSync(lockPath);
        if (!info.isFile()) return false;
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT" && Date.now() < deadline)
          continue;
        return false;
      }
      const rem = deadline - Date.now();
      if (rem <= 0) return false;
      Atomics.wait(SLEEPER, 0, 0, Math.min(5 + Math.floor(Math.random() * 15), rem));
    }
  }
}

export function recordOutcome(path: string, nowIso: string, outcome: HookOutcome): void {
  const lockPath = `${path}.lock`;
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    return;
  }
  if (!acquireLock(lockPath)) return;
  try {
    const next = readCounters(path);
    next.invocations += 1;
    if (outcome === "fast_exit") next.fast_exits += 1;
    else if (outcome === "snapshot_failure") next.snapshot_failures += 1;
    else if (outcome === "continuation") next.continuations_emitted += 1;
    next.last_invocation_at = nowIso;
    writeCounters(path, next);
  } finally {
    try {
      rmSync(lockPath, { force: true });
    } catch {
      // Best-effort unlock; stale locks expire after 5 s.
    }
  }
}

export function formatStatus(path: string): string {
  const c = readCounters(path);
  return `invocations: ${c.invocations}\nfast_exits: ${c.fast_exits}\nsnapshot_failures: ${c.snapshot_failures}\ncontinuations_emitted: ${c.continuations_emitted}\nlast_invocation_at: ${c.last_invocation_at ?? "none"}\n`;
}
