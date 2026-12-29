// Event-driven Stop hook (`orch hook stop`): runs when a harness turn ends, reads the harness
// payload on stdin, and prints ONE JSON line (always exiting 0, fail-open). When a thread waits
// only on external tasks (no active subagents/children), a provider is available, and independent
// ready work exists (reusing #2731 `waiting-external` classification via `observe()`), asks the
// harness to continue ONCE (`decision: "block"` for Claude/Codex, `"continue"` for Antigravity).
// `--status` prints integer/ISO counters only without invoking the snapshot command.
import { randomBytes } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { assetsPath, loadAssets } from "../core/assets.ts";
import { readStdin } from "../lifecycle-stdin.ts";
import { pythonRegex } from "../parity/regex.ts";
import { observe } from "./classify.ts";
import { fleetSettings } from "./fleet-settings.ts";
import type { ConversationRow, PlanInput } from "./model.ts";
import { indexPlans } from "./plan-index.ts";
import { hasAvailableProvider, supervisionSettings, tickSettings } from "./settings.ts";
import { runSnapshotCommand, type SnapshotThread } from "./snapshot-command.ts";
import { readText } from "./state.ts";
import { parseInstant } from "./text.ts";

const MAX_PAYLOAD_BYTES = 256 * 1024;
const SNAPSHOT_TIMEOUT_SECONDS = 8;
const MAX_REASON_ITEMS = 5;
const SAFE_ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9._-]{1,64}\Z`);
const STOP_TERMINATION = pythonRegex(
  String.raw`error|cancel(?:l)?ed|interrupt(?:ed)?|fail(?:ed|ure)?|timeout|abort(?:ed)?`,
  "i",
);
const BYPASS_WAIT_MS = 25 * 60_000;
const ACTIVE_CHILD_STATUSES = new Set(["running", "queued", "waiting"]);

type Harness = "claude" | "codex" | "antigravity";
type Env = Readonly<Record<string, string | undefined>>;

interface Counters {
  invocations: number;
  fast_exits: number;
  snapshot_failures: number;
  continuations_emitted: number;
  last_invocation_at: string | null;
}

function emptyCounters(): Counters {
  return {
    invocations: 0,
    fast_exits: 0,
    snapshot_failures: 0,
    continuations_emitted: 0,
    last_invocation_at: null,
  };
}

function countersPath(env: Env, home: string): string {
  const xdg = env.XDG_STATE_HOME;
  const base = xdg !== undefined && xdg !== "" ? xdg : join(home, ".local", "state");
  return join(base, "agent-orchestration", "hook-stop-counters.json");
}

function safeCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function readCounters(path: string): Counters {
  try {
    const text = readText(path);
    if (text === undefined) return emptyCounters();
    const raw: unknown = JSON.parse(text);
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
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, JSON.stringify(counters) + "\n", undefined, "utf8");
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

function recordOutcome(
  path: string,
  nowIso: string,
  outcome: "fast_exit" | "snapshot_failure" | "continuation" | "quiet",
): void {
  const next = readCounters(path);
  next.invocations += 1;
  if (outcome === "fast_exit") next.fast_exits += 1;
  else if (outcome === "snapshot_failure") next.snapshot_failures += 1;
  else if (outcome === "continuation") next.continuations_emitted += 1;
  next.last_invocation_at = nowIso;
  writeCounters(path, next);
}

function formatStatus(path: string): string {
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

function parseFlags(
  args: readonly string[],
): { status: true } | { status: false; harness?: Harness } | undefined {
  let harness: Harness | undefined;
  let status = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--status") {
      status = true;
    } else if (arg === "--harness") {
      const value = args[i + 1];
      if (value !== "claude" && value !== "codex" && value !== "antigravity") return undefined;
      harness = value;
      i += 1;
    } else {
      return undefined;
    }
  }
  return status
    ? { status: true }
    : harness === undefined
      ? { status: false }
      : { status: false, harness };
}

function detectHarness(payload: Record<string, unknown>, override?: Harness): Harness {
  if (override !== undefined) return override;
  if (Object.hasOwn(payload, "continuationActive")) return "antigravity";
  return "claude";
}

function isFastExitPayload(payload: Record<string, unknown>): boolean {
  if (payload.stop_hook_active === true || payload.continuationActive === true) return true;
  if (payload.fullyIdle === false) return true;
  if (
    typeof payload.terminationReason === "string" &&
    STOP_TERMINATION.test(payload.terminationReason)
  )
    return true;
  return false;
}

function isExternalOnlyWaiting(row: SnapshotThread): boolean {
  if (row.status !== "waiting" || row.blockedOnWait || row.waitingForInput) return false;
  if (row.children.some((child) => ACTIVE_CHILD_STATUSES.has(String(child.status)))) return false;
  if (row.pendingTasks.length === 0) return false;
  return row.pendingTasks.every((task) => {
    const kind = task.kind;
    const child = task.childThreadId;
    const hasChild = typeof child === "string" && child !== "";
    return typeof kind === "string" && kind.length > 0 && kind !== "subagent" && !hasChild;
  });
}

function loadPlans(
  assetsFile: string,
  assets: Parameters<typeof tickSettings>[0],
  env: Env,
  home: string,
  maxChars: number,
): PlanInput[] {
  const fleet = fleetSettings(assets, assetsFile, env, home);
  const dirs =
    !("error" in fleet) && fleet.plansDirs.length > 0
      ? fleet.plansDirs
      : [join(dirname(assetsFile), "plans")];
  const plans: PlanInput[] = [];
  for (const dir of dirs) {
    try {
      plans.push(...indexPlans(dir, { maxChars, home, rebuild: false }).plans);
    } catch {
      // Skip unreadable dirs; fail-open.
    }
  }
  return plans;
}

function emit(stdout: (text: string) => void, text: string): number {
  stdout(text);
  return 0;
}

export async function runStopHookCli(
  args: readonly string[],
  env: Env,
  stdout: (text: string) => void = (text) => process.stdout.write(text),
  clock: () => number = Date.now,
): Promise<number> {
  const home = env.HOME ?? homedir();
  const cPath = countersPath(env, home);
  const parsed = parseFlags(args);
  if (parsed === undefined) return emit(stdout, "{}\n");
  if (parsed.status) return emit(stdout, formatStatus(cPath));

  const nowMs = clock();
  const nowIso = new Date(nowMs).toISOString();
  const fastExit = () => {
    recordOutcome(cPath, nowIso, "fast_exit");
    return emit(stdout, "{}\n");
  };

  if (env.AO_HOOK_STOP === "off") return fastExit();
  const threadId = env.T3CODE_THREAD_ID?.trim() ?? "";
  if (threadId === "") return fastExit();

  const read = await readStdin(MAX_PAYLOAD_BYTES);
  if (!read.ok) return fastExit();
  let raw: unknown;
  try {
    raw = JSON.parse(read.text);
  } catch {
    return fastExit();
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fastExit();
  const payload = raw as Record<string, unknown>;
  if (isFastExitPayload(payload)) return fastExit();
  const harness = detectHarness(payload, parsed.harness);

  const file = assetsPath(env, home);
  const loaded = loadAssets(file, (p) => {
    const text = readText(p);
    return text === undefined ? undefined : new TextEncoder().encode(text);
  });
  if (!loaded.ok) return fastExit();

  const sup = supervisionSettings(loaded.assets, []);
  if (sup.snapshot.command === undefined || sup.snapshot.invalid !== undefined) return fastExit();
  if (sup.externalWaitMinutes <= 0) return fastExit();
  if (!hasAvailableProvider(loaded.assets, nowMs)) return fastExit();

  const snap = runSnapshotCommand(sup.snapshot, env, clock, SNAPSHOT_TIMEOUT_SECONDS, [
    "--thread",
    threadId,
  ]);
  if (!snap.ok) {
    recordOutcome(cPath, nowIso, "snapshot_failure");
    return emit(stdout, "{}\n");
  }
  const row = snap.snapshot.threads.find((entry) => entry.id === threadId);
  if (row === undefined) {
    recordOutcome(cPath, nowIso, "snapshot_failure");
    return emit(stdout, "{}\n");
  }
  if (!isExternalOnlyWaiting(row)) {
    recordOutcome(cPath, nowIso, "quiet");
    return emit(stdout, "{}\n");
  }

  const settings = tickSettings(loaded.assets);
  const plans = loadPlans(file, loaded.assets, env, home, settings.maxChars);
  const now = parseInstant(nowIso);
  if (now === undefined) {
    recordOutcome(cPath, nowIso, "quiet");
    return emit(stdout, "{}\n");
  }
  const conv: ConversationRow = {
    id: threadId,
    status: "waiting",
    last_run_outcome: "unknown",
    last_activity_at: new Date(nowMs - BYPASS_WAIT_MS).toISOString(),
    pending_background_work: true,
    waiting_on: "external",
  };
  const { observations } = observe({
    input: {
      now: now.iso,
      day: now.iso.slice(0, 10),
      plans,
      threads: [conv],
      stall: settings.stall,
      statePrefixes: settings.statePrefixes,
      externalWaitMinutes: 1,
      hasAvailableProvider: true,
    },
    threads: new Map([[threadId, conv]]),
    prefixes: settings.statePrefixes,
    now,
  });

  const itemIds: string[] = [];
  for (const obs of observations) {
    if (obs.classification !== "waiting-external" || obs.thread !== threadId) continue;
    if (SAFE_ITEM_ID.test(obs.item) && !itemIds.includes(obs.item)) itemIds.push(obs.item);
    if (itemIds.length >= MAX_REASON_ITEMS) break;
  }
  if (itemIds.length === 0) {
    recordOutcome(cPath, nowIso, "quiet");
    return emit(stdout, "{}\n");
  }

  recordOutcome(cPath, nowIso, "continuation");
  const decision = harness === "antigravity" ? "continue" : "block";
  const reason = `Ready work remains: ${itemIds.join(", ")}. Continue with it before waiting.`;
  return emit(stdout, JSON.stringify({ decision, reason }) + "\n");
}
