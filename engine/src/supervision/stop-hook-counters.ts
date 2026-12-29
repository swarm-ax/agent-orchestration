// Best-effort atomic counters for `orch hook stop` under `<XDG_STATE_HOME>/agent-orchestration/`.
import {
  closeSync,
  constants,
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

interface Counters {
  invocations: number;
  fast_exits: number;
  snapshot_failures: number;
  continuations_emitted: number;
  last_invocation_at: string | null;
}

export type HookOutcome = "fast_exit" | "snapshot_failure" | "continuation" | "quiet";

function emptyCounters(): Counters {
  return {
    invocations: 0,
    fast_exits: 0,
    snapshot_failures: 0,
    continuations_emitted: 0,
    last_invocation_at: null,
  };
}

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
  const base = xdg !== undefined && xdg !== "" ? xdg : join(home, ".local", "state");
  return join(base, "agent-orchestration", "hook-stop-counters.json");
}

function safeCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function readCounters(path: string): Counters {
  try {
    const got = readRegular(path, MAX_COUNTERS_BYTES);
    if ("skip" in got) return emptyCounters();
    const raw: unknown = JSON.parse(got.bytes.toString("utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyCounters();
    const row = raw as Record<string, unknown>;
    return {
      invocations: safeCount(row.invocations),
      fast_exits: safeCount(row.fast_exits),
      snapshot_failures: safeCount(row.snapshot_failures),
      continuations_emitted: safeCount(row.continuations_emitted),
      last_invocation_at:
        typeof row.last_invocation_at === "string" &&
        parseInstant(row.last_invocation_at) !== undefined
          ? row.last_invocation_at
          : null,
    };
  } catch {
    return emptyCounters();
  }
}

function writeCounters(path: string, counters: Counters): void {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const tmp = `${path}.${process.pid}.${suffix}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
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

export function recordOutcome(path: string, nowIso: string, outcome: HookOutcome): void {
  const next = readCounters(path);
  next.invocations += 1;
  if (outcome === "fast_exit") next.fast_exits += 1;
  else if (outcome === "snapshot_failure") next.snapshot_failures += 1;
  else if (outcome === "continuation") next.continuations_emitted += 1;
  next.last_invocation_at = nowIso;
  writeCounters(path, next);
}

export function formatStatus(path: string): string {
  const c = readCounters(path);
  return (
    [
      `invocations: ${c.invocations}`,
      `fast_exits: ${c.fast_exits}`,
      `snapshot_failures: ${c.snapshot_failures}`,
      `continuations_emitted: ${c.continuations_emitted}`,
      `last_invocation_at: ${c.last_invocation_at ?? "none"}`,
    ].join("\n") + "\n"
  );
}
