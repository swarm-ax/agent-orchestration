// Best-effort atomic counters (lock-serialized) and safe regular-file config reads for `orch hook stop`.
import { createHash } from "node:crypto";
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

import { pythonRegex } from "../parity/regex.ts";
import { readRegular } from "./plans.ts";
import { parseInstant } from "./text.ts";

const MAX_ASSETS_BYTES = 1024 * 1024;
const MAX_COUNTERS_BYTES = 64 * 1024;
const CONTINUATION_COOLDOWN_MS = 30 * 60_000;
// A digest and timestamp per entry fit under the existing 64 KiB read limit.
const MAX_RECENT_CONTINUATIONS = 512;
const LOCK_WAIT_MS = 1000;
const LOCK_STALE_MS = 5000;
const SLEEPER = new Int32Array(new SharedArrayBuffer(4));

interface Counters {
  invocations: number;
  fast_exits: number;
  snapshot_failures: number;
  continuations_emitted: number;
  internal_errors: number;
  last_error: string | null;
  last_invocation_at: string | null;
  recent_continuations: Record<string, unknown>;
}

/** An unexpected exception, by class only: its message can hold paths or payload text. */
export type InternalError = { errorClass: string };
export type Continuation = { id: string; path: string; bytes: Buffer };
type HookOutcome = "fast_exit" | "snapshot_failure" | "quiet" | InternalError | Continuation;

const emptyCounters = (): Counters => ({
  invocations: 0,
  fast_exits: 0,
  snapshot_failures: 0,
  continuations_emitted: 0,
  internal_errors: 0,
  last_error: null,
  last_invocation_at: null,
  recent_continuations: {},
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

const ERROR_NAME = pythonRegex(String.raw`\A[A-Za-z]{1,64}\Z`);
const errorName = (v: unknown): string | null =>
  typeof v === "string" && ERROR_NAME.test(v) ? v : null;

export const internalError = (error: unknown): InternalError => ({
  errorClass: (error instanceof Error ? errorName(error.name) : null) ?? "Unknown",
});

const safeCount = (v: unknown): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;

function readCounters(path: string): Counters | undefined {
  try {
    const got = readRegular(path, MAX_COUNTERS_BYTES);
    if ("skip" in got) return undefined;
    const raw: unknown = JSON.parse(got.bytes.toString("utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const row = raw as Record<string, unknown>;
    const stamp = row.last_invocation_at;
    const recent = row.recent_continuations;
    // Counters written before the cooldown was introduced have no continuation map.
    if (
      recent !== undefined &&
      (typeof recent !== "object" || recent === null || Array.isArray(recent))
    )
      return undefined;
    return {
      invocations: safeCount(row.invocations),
      fast_exits: safeCount(row.fast_exits),
      snapshot_failures: safeCount(row.snapshot_failures),
      continuations_emitted: safeCount(row.continuations_emitted),
      internal_errors: safeCount(row.internal_errors),
      last_error: errorName(row.last_error),
      last_invocation_at:
        typeof stamp === "string" && parseInstant(stamp) !== undefined ? stamp : null,
      recent_continuations: (recent as Record<string, unknown> | undefined) ?? {},
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? emptyCounters() : undefined;
  }
}

function writeCounters(path: string, counters: Counters): boolean {
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, JSON.stringify(counters) + "\n");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    return true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup; never affect hook output.
    }
    return false;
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

/** Claim a continuation and count it in the same locked update. */
export function recordOutcome(path: string, nowIso: string, outcome: HookOutcome): boolean {
  const lockPath = `${path}.lock`;
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    return false;
  }
  if (!acquireLock(lockPath)) return false;
  try {
    const next = readCounters(path);
    if (next === undefined) return false;
    const now = Date.parse(nowIso);
    for (const [key, stamp] of Object.entries(next.recent_continuations)) {
      if (key.length !== 64 || typeof stamp !== "number" || !Number.isSafeInteger(stamp)) {
        return false;
      }
      if (now - stamp >= CONTINUATION_COOLDOWN_MS) delete next.recent_continuations[key];
    }
    next.invocations += 1;
    let claimed = false;
    if (outcome === "fast_exit") next.fast_exits += 1;
    else if (outcome === "snapshot_failure") next.snapshot_failures += 1;
    else if (typeof outcome === "object" && "errorClass" in outcome) {
      next.internal_errors += 1;
      next.last_error = outcome.errorClass;
    } else if (typeof outcome === "object") {
      const key = createHash("sha256")
        .update(JSON.stringify([outcome.path, outcome.id]))
        .update(outcome.bytes)
        .digest("hex");
      if (
        !Object.hasOwn(next.recent_continuations, key) &&
        Object.keys(next.recent_continuations).length < MAX_RECENT_CONTINUATIONS
      ) {
        next.recent_continuations[key] = now;
        next.continuations_emitted += 1;
        claimed = true;
      }
    }
    next.last_invocation_at = nowIso;
    return writeCounters(path, next) && claimed;
  } finally {
    try {
      rmSync(lockPath, { force: true });
    } catch {
      // Best-effort unlock; stale locks expire after 5 s.
    }
  }
}

export function formatStatus(path: string): string {
  const c = readCounters(path) ?? emptyCounters();
  return `invocations: ${c.invocations}\nfast_exits: ${c.fast_exits}\nsnapshot_failures: ${c.snapshot_failures}\ncontinuations_emitted: ${c.continuations_emitted}\nlast_invocation_at: ${c.last_invocation_at ?? "none"}\ninternal_errors: ${c.internal_errors}\nlast_error: ${c.last_error ?? "none"}\n`;
}
