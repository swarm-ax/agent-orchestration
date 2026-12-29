// Event-driven Stop hook (`orch hook stop`): runs when a harness turn ends, reads the harness
// payload on stdin, and prints ONE JSON line (always exiting 0, fail-open). When a thread waits
// only on external tasks (no active subagents/children), a provider is available, and independent
// ready work exists (reusing `waiting-external` classification via `observe()`), asks the
// harness to continue ONCE (`decision: "block"` for Claude/Codex, `"continue"` for Antigravity).
// `--status` prints integer/ISO counters only without invoking the snapshot command.
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { assetsPath, loadAssets } from "../core/assets.ts";
import { readStdin } from "../lifecycle-stdin.ts";
import { observe } from "./classify.ts";
import { fleetSettings } from "./fleet-settings.ts";
import { indexPlans } from "./plan-index.ts";
import {
  hasAvailableProvider,
  pendingResumeRefs,
  supervisionSettings,
  tickSettings,
} from "./settings.ts";
import { runSnapshotCommand, type SnapshotThread } from "./snapshot-command.ts";
import { countersPath, formatStatus, readBytes, recordOutcome } from "./stop-hook-counters.ts";

const MAX_PAYLOAD_BYTES = 256 * 1024;
const SNAPSHOT_TIMEOUT_SECONDS = 8;
const BYPASS_WAIT_MS = 25 * 60_000;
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
type ObserveContext = Parameters<typeof observe>[0];
type PlanList = ObserveContext["input"]["plans"][number][];
type ConversationRow = ObserveContext["input"]["threads"][number];

function isSafeItemId(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const ok =
      (code >= 48 && code <= 57) || // 0-9
      (code >= 65 && code <= 90) || // A-Z
      (code >= 97 && code <= 122) || // a-z
      code === 46 || // .
      code === 95 || // _
      code === 45; // -
    if (!ok) return false;
  }
  return true;
}

function isStopTermination(reason: string): boolean {
  const lower = reason.toLowerCase();
  return STOP_TERMS.some((term) => lower.includes(term));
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
  if (typeof payload.terminationReason === "string" && isStopTermination(payload.terminationReason))
    return true;
  return false;
}

function isExternalOnlyWaiting(row: SnapshotThread): boolean {
  if (row.status !== "waiting" || row.blockedOnWait || row.waitingForInput) return false;
  if (!row.children.every((child) => TERMINAL_CHILD_STATUSES.has(String(child.status))))
    return false;
  if (row.pendingTasks.length === 0) return false;
  // Mirror commands/board/listing.ts:112: only all-`monitor` tasks with no childThreadId are external.
  return row.pendingTasks.every((task) => {
    const child = task.childThreadId;
    const hasChild = typeof child === "string" && child !== "";
    return task.kind === "monitor" && !hasChild;
  });
}

function loadPlans(
  assetsFile: string,
  assets: Parameters<typeof tickSettings>[0],
  env: Env,
  home: string,
  maxChars: number,
): PlanList {
  const fleet = fleetSettings(assets, assetsFile, env, home);
  const dirs =
    !("error" in fleet) && fleet.plansDirs.length > 0
      ? fleet.plansDirs
      : [join(dirname(assetsFile), "plans")];
  const plans: PlanList = [];
  for (const dir of dirs) {
    try {
      plans.push(...indexPlans(dir, { maxChars, home, rebuild: false, write: false }).plans);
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

async function readHookPayload(): Promise<Record<string, unknown> | undefined> {
  const read = await readStdin(MAX_PAYLOAD_BYTES);
  if (!read.ok) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(read.text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}

function observeWaitingExternal(
  plans: PlanList,
  threadId: string,
  conv: ConversationRow,
  settings: ReturnType<typeof tickSettings>,
  assets: Parameters<typeof tickSettings>[0],
  nowMs: number,
  nowIso: string,
) {
  const { observations } = observe({
    input: {
      now: nowIso,
      day: nowIso.slice(0, 10),
      plans,
      threads: [conv],
      stall: settings.stall,
      statePrefixes: settings.statePrefixes,
      hasAvailableProvider: true,
      resumeRefs: pendingResumeRefs(assets, nowMs),
    },
    threads: new Map([[threadId, conv]]),
    prefixes: settings.statePrefixes,
    now: { iso: nowIso, micros: nowMs * 1000, offset: true },
  });
  return observations.find(
    (entry) => entry.classification === "waiting-external" && entry.thread === threadId,
  );
}

function linkedCandidate(plan: PlanList[number], threadId: string): PlanList[number] {
  // Exclude pending items already assigned to a thread while keeping done dependencies intact.
  const items = plan.items.map((item) =>
    item.threads.length === 0
      ? item
      : {
          id: item.id,
          state: item.state,
          needs: item.needs,
          threads: item.threads,
          ...(item.thread_harnesses === undefined
            ? {}
            : { thread_harnesses: item.thread_harnesses }),
          held: true,
          ...(item.after === undefined ? {} : { after: item.after }),
          ...(item.prIssue === undefined ? {} : { prIssue: item.prIssue }),
        },
  );
  return {
    slug: plan.slug,
    owner: threadId,
    ...(plan.holds === undefined ? {} : { holds: plan.holds }),
    ...(plan.planHeld === undefined ? {} : { planHeld: plan.planHeld }),
    ...(plan.reserved === undefined ? {} : { reserved: plan.reserved }),
    ...(plan.dispatchUnreadable === undefined
      ? {}
      : { dispatchUnreadable: plan.dispatchUnreadable }),
    items,
    ...(plan.repo === undefined ? {} : { repo: plan.repo }),
  };
}

function readyItemIdForThread(
  file: string,
  assets: Parameters<typeof tickSettings>[0],
  env: Env,
  home: string,
  threadId: string,
  nowMs: number,
  nowIso: string,
): string | undefined {
  const settings = tickSettings(assets);
  const plans = loadPlans(file, assets, env, home, settings.maxChars);
  const conv: ConversationRow = {
    id: threadId,
    status: "waiting",
    last_run_outcome: "unknown",
    last_activity_at: new Date(nowMs - BYPASS_WAIT_MS).toISOString(),
    pending_background_work: true,
    waiting_on: "external",
  };
  const obs = observeWaitingExternal(plans, threadId, conv, settings, assets, nowMs, nowIso);
  if (obs === undefined) return undefined;
  const plan = plans.find((entry) => entry.slug === obs.plan);
  if (plan === undefined) return undefined;
  const itemId =
    plan.owner === threadId
      ? obs.item
      : observeWaitingExternal(
          [linkedCandidate(plan, threadId)],
          threadId,
          conv,
          settings,
          assets,
          nowMs,
          nowIso,
        )?.item;
  return itemId !== undefined && isSafeItemId(itemId) ? itemId : undefined;
}

function loadEligibleConfig(env: Env, home: string, nowMs: number) {
  const file = assetsPath(env, home);
  const loaded = loadAssets(file, readBytes);
  if (!loaded.ok) return undefined;
  const sup = supervisionSettings(loaded.assets);
  if (sup.snapshot.command === undefined || sup.snapshot.invalid !== undefined) return undefined;
  if (!hasAvailableProvider(loaded.assets, nowMs)) return undefined;
  return { file, assets: loaded.assets, snapshot: sup.snapshot };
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
  const finish = (outcome: "fast_exit" | "snapshot_failure" | "quiet") => {
    recordOutcome(cPath, nowIso, outcome);
    return emit(stdout, "{}\n");
  };

  if (env.AO_HOOK_STOP === "off") return finish("fast_exit");
  const threadId = env.T3CODE_THREAD_ID?.trim() ?? "";
  if (threadId === "") return finish("fast_exit");

  const payload = await readHookPayload();
  if (payload === undefined || isFastExitPayload(payload)) return finish("fast_exit");
  const harness = detectHarness(payload, parsed.harness);

  const config = loadEligibleConfig(env, home, nowMs);
  if (config === undefined) return finish("fast_exit");

  const snap = runSnapshotCommand(config.snapshot, env, clock, SNAPSHOT_TIMEOUT_SECONDS, [
    "--thread",
    threadId,
  ]);
  const row = snap.ok ? snap.snapshot.threads.find((entry) => entry.id === threadId) : undefined;
  if (row === undefined) return finish("snapshot_failure");
  if (!isExternalOnlyWaiting(row)) return finish("quiet");

  const itemId = readyItemIdForThread(
    config.file,
    config.assets,
    env,
    home,
    threadId,
    nowMs,
    nowIso,
  );
  if (itemId === undefined) return finish("quiet");

  recordOutcome(cPath, nowIso, "continuation");
  const decision = harness === "antigravity" ? "continue" : "block";
  const reason = `Ready work remains: ${itemId}. Continue with it before waiting.`;
  return emit(stdout, JSON.stringify({ decision, reason }) + "\n");
}
