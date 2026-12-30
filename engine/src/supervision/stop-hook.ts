// Event-driven Stop hook (`orch hook stop`): reads the harness payload on stdin and prints ONE
// JSON line (always exit 0, fail-open). Checks the live snapshot, then reuses observe()'s
// ready-work rules for owned plans and their dispatch receipts.
// Coordinator-linked plans answer `{}` until a follow-up PR adds them.
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { assetsPath, loadAssets } from "../core/assets.ts";
import { readStdin } from "../lifecycle-stdin.ts";
import { observe } from "./classify.ts";
import { fleetSettings } from "./fleet-settings.ts";
import { readPlans, reservedItems, withReserved } from "./plans.ts";
import {
  hasAvailableProvider,
  pendingResumeRefs,
  supervisionSettings,
  tickSettings,
} from "./settings.ts";
import { runSnapshotCommand, type SnapshotThread } from "./snapshot-command.ts";
import {
  countersPath,
  formatStatus,
  internalError,
  readBytes,
  recordOutcome,
  type Continuation,
} from "./stop-hook-counters.ts";

const MAX_PAYLOAD_BYTES = 256 * 1024;
const SNAPSHOT_TIMEOUT_SECONDS = 8;
const BYPASS_WAIT_MS = 25 * 60_000;
const STOP_DECISION = { claude: "block", codex: "block", antigravity: "continue" } as const;
const STOP_RUN_STATUSES = new Set(["running", "waiting", "idle", "completed"]);
const TERMINAL_CHILD_STATUSES = new Set([
  "idle",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);
const STOP_TERMS = ["error", "cancel", "interrupt", "fail", "timeout", "abort"];

type Harness = "claude" | "codex" | "antigravity";
type Env = Readonly<Record<string, string | undefined>>;
type ObserveInput = Parameters<typeof observe>[0]["input"];
type Plan = ObserveInput["plans"][number];
type ConvRow = ObserveInput["threads"][number];
type Assets = Parameters<typeof tickSettings>[0];

function isSafeItemId(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (!(
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 45 ||
      c === 46 ||
      c === 95
    ))
      return false;
  }
  return true;
}

function parseFlags(
  args: readonly string[],
): { status: true } | { status: false; harness?: Harness } | undefined {
  let harness: Harness | undefined;
  let status = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--status") status = true;
    else if (arg === "--harness") {
      const value = args[i + 1];
      if (value !== "claude" && value !== "codex" && value !== "antigravity") return undefined;
      harness = value;
      i += 1;
    } else return undefined;
  }
  return status
    ? { status: true }
    : harness === undefined
      ? { status: false }
      : { status: false, harness };
}

function isFastExitPayload(payload: Record<string, unknown>): boolean {
  const reason = payload.terminationReason;
  return (
    payload.stop_hook_active === true ||
    payload.continuationActive === true ||
    payload.fullyIdle === false ||
    (typeof reason === "string" && STOP_TERMS.some((term) => reason.toLowerCase().includes(term)))
  );
}

/**
 * Command tasks block even when awaited, because a queue wait and a running build have
 * the same snapshot shape. Once the contract distinguishes external command waits,
 * extend the kind check here to accept them while still rejecting child-linked tasks.
 */
function isExternalTask(task: SnapshotThread["pendingTasks"][number]): boolean {
  return (
    task.kind === "monitor" &&
    (task.childThreadId === undefined || task.childThreadId === null || task.childThreadId === "")
  );
}

function canContinue(row: SnapshotThread): boolean {
  return (
    STOP_RUN_STATUSES.has(row.status) &&
    !row.blockedOnWait &&
    !row.waitingForInput &&
    row.children.every((child) => TERMINAL_CHILD_STATUSES.has(String(child.status))) &&
    row.pendingTasks.every(isExternalTask)
  );
}

function loadOwnedPlans(
  assetsFile: string,
  assets: Assets,
  env: Env,
  home: string,
  maxChars: number,
  threadId: string,
): { path: string; plan: Plan; bytes: Buffer }[] {
  const fleet = fleetSettings(assets, assetsFile, env, home);
  const dirs =
    !("error" in fleet) && fleet.plansDirs.length > 0
      ? fleet.plansDirs
      : [join(dirname(assetsFile), "plans")];
  const plans: { path: string; plan: Plan; bytes: Buffer }[] = [];
  for (const dir of dirs) {
    try {
      readPlans(dir, maxChars, home, (plan, path, bytes) => {
        if (plan.owner === threadId) plans.push({ path, plan, bytes });
      });
    } catch {
      // Skip unreadable dirs; fail-open.
    }
  }
  return plans;
}

async function readHookPayload(): Promise<Record<string, unknown> | undefined> {
  const read = await readStdin(MAX_PAYLOAD_BYTES);
  if (!read.ok) return undefined;
  try {
    const raw: unknown = JSON.parse(read.text);
    return typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readyItem(
  file: string,
  assets: Assets,
  env: Env,
  home: string,
  threadId: string,
  nowMs: number,
  nowIso: string,
): Continuation | undefined {
  const settings = tickSettings(assets);
  const resumeRefs = pendingResumeRefs(assets, nowMs);
  const conv: ConvRow = {
    id: threadId,
    status: "waiting",
    last_run_outcome: "unknown",
    last_activity_at: new Date(nowMs - BYPASS_WAIT_MS).toISOString(),
    pending_background_work: true,
    waiting_on: "external",
  };
  for (const { path, plan, bytes } of loadOwnedPlans(
    file,
    assets,
    env,
    home,
    settings.maxChars,
    threadId,
  )) {
    const readyPlan = withReserved(plan, reservedItems(path));
    const { observations } = observe({
      input: {
        now: nowIso,
        day: nowIso.slice(0, 10),
        plans: [readyPlan],
        threads: [conv],
        stall: settings.stall,
        statePrefixes: settings.statePrefixes,
        hasAvailableProvider: true,
        resumeRefs,
      },
      threads: new Map([[threadId, conv]]),
      prefixes: settings.statePrefixes,
      now: { iso: nowIso, micros: nowMs * 1000, offset: true },
    });
    const obs = observations.find(
      (e) => e.classification === "waiting-external" && e.thread === threadId,
    );
    if (obs !== undefined && isSafeItemId(obs.item)) return { id: obs.item, path, bytes };
  }
  return undefined;
}

function loadEligibleConfig(env: Env, home: string, nowMs: number) {
  const file = assetsPath(env, home);
  const loaded = loadAssets(file, readBytes);
  if (!loaded.ok) return undefined;
  const sup = supervisionSettings(loaded.assets);
  if (sup.snapshot.command === undefined || sup.snapshot.invalid !== undefined) return undefined;
  return hasAvailableProvider(loaded.assets, nowMs)
    ? { file, assets: loaded.assets, snapshot: sup.snapshot }
    : undefined;
}

/** Runs the hook; an unexpected exception is counted (class only) and still answers `{}`. */
export async function runStopHookCli(
  args: readonly string[],
  env: Env,
  stdout: (text: string) => void = (text) => process.stdout.write(text),
  clock: () => number = Date.now,
): Promise<number> {
  const home = env.HOME ?? homedir();
  const cPath = countersPath(env, home);
  try {
    return await answerStop(args, env, stdout, clock, home, cPath);
  } catch (error) {
    try {
      recordOutcome(cPath, new Date().toISOString(), internalError(error));
    } catch {
      // Counting is best-effort; the harness still needs its answer.
    }
    stdout("{}\n");
    return 0;
  }
}

async function answerStop(
  args: readonly string[],
  env: Env,
  stdout: (text: string) => void,
  clock: () => number,
  home: string,
  cPath: string,
): Promise<number> {
  const parsed = parseFlags(args);
  if (parsed === undefined) {
    stdout("{}\n");
    return 0;
  }
  if (parsed.status) {
    stdout(formatStatus(cPath));
    return 0;
  }
  const nowMs = clock();
  const nowIso = new Date(nowMs).toISOString();
  const finish = (outcome: "fast_exit" | "snapshot_failure" | "quiet") => {
    recordOutcome(cPath, nowIso, outcome);
    stdout("{}\n");
    return 0;
  };
  if (env.AO_HOOK_STOP === "off") return finish("fast_exit");
  const threadId = env.T3CODE_THREAD_ID?.trim() ?? "";
  if (threadId === "") return finish("fast_exit");
  const payload = await readHookPayload();
  if (payload === undefined || isFastExitPayload(payload)) return finish("fast_exit");
  const harness: Harness =
    parsed.harness ?? (Object.hasOwn(payload, "continuationActive") ? "antigravity" : "claude");
  const config = loadEligibleConfig(env, home, nowMs);
  if (config === undefined) return finish("fast_exit");
  const snap = runSnapshotCommand(config.snapshot, env, clock, SNAPSHOT_TIMEOUT_SECONDS, [
    "--thread",
    threadId,
  ]);
  const row = snap.ok ? snap.snapshot.threads.find((entry) => entry.id === threadId) : undefined;
  if (row === undefined) return finish("snapshot_failure");
  if (!canContinue(row)) return finish("quiet");
  const item = readyItem(config.file, config.assets, env, home, threadId, nowMs, nowIso);
  if (item === undefined) return finish("quiet");
  if (!recordOutcome(cPath, nowIso, item)) {
    stdout("{}\n");
    return 0;
  }
  stdout(
    JSON.stringify({
      decision: STOP_DECISION[harness],
      reason: `Ready work remains: ${item.id}. Continue with it before waiting.`,
    }) + "\n",
  );
  return 0;
}
