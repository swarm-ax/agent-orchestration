// Event-driven Stop hook (`orch hook stop`): reads the harness payload on stdin and prints ONE
// JSON line (always exit 0, fail-open). Reuses `observe()`'s `waiting-external` classification.
// `--status` prints integer/ISO counters only without calling the snapshot command.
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

function isExternalOnlyWaiting(row: SnapshotThread): boolean {
  if (row.status !== "waiting" || row.blockedOnWait || row.waitingForInput) return false;
  if (!row.children.every((child) => TERMINAL_CHILD_STATUSES.has(String(child.status))))
    return false;
  // Mirror commands/board/listing.ts:112: only all-`monitor` tasks with no childThreadId are external.
  return (
    row.pendingTasks.length > 0 &&
    row.pendingTasks.every(
      (task) =>
        task.kind === "monitor" &&
        !(typeof task.childThreadId === "string" && task.childThreadId !== ""),
    )
  );
}

function loadPlans(
  assetsFile: string,
  assets: Assets,
  env: Env,
  home: string,
  maxChars: number,
): Plan[] {
  const fleet = fleetSettings(assets, assetsFile, env, home);
  const dirs =
    !("error" in fleet) && fleet.plansDirs.length > 0
      ? fleet.plansDirs
      : [join(dirname(assetsFile), "plans")];
  const plans: Plan[] = [];
  for (const dir of dirs) {
    try {
      plans.push(...indexPlans(dir, { maxChars, home, rebuild: false, write: false }).plans);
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

type EvalCtx = {
  threadId: string;
  conv: ConvRow;
  settings: ReturnType<typeof tickSettings>;
  resumeRefs: ReadonlySet<string>;
  nowMs: number;
  nowIso: string;
};

function observeExternal(plans: readonly Plan[], ctx: EvalCtx) {
  const { observations } = observe({
    input: {
      now: ctx.nowIso,
      day: ctx.nowIso.slice(0, 10),
      plans,
      threads: [ctx.conv],
      stall: ctx.settings.stall,
      statePrefixes: ctx.settings.statePrefixes,
      hasAvailableProvider: true,
      resumeRefs: ctx.resumeRefs,
    },
    threads: new Map([[ctx.threadId, ctx.conv]]),
    prefixes: ctx.settings.statePrefixes,
    now: { iso: ctx.nowIso, micros: ctx.nowMs * 1000, offset: true },
  });
  return observations.find(
    (e) => e.classification === "waiting-external" && e.thread === ctx.threadId,
  );
}

function linkedCandidate(plan: Plan, threadId: string): Plan {
  // Exclude pending items already assigned to a thread while keeping done deps intact; no spreads (SC6014).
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

function readyItemId(
  file: string,
  assets: Assets,
  env: Env,
  home: string,
  threadId: string,
  nowMs: number,
  nowIso: string,
): string | undefined {
  const settings = tickSettings(assets);
  const plans = loadPlans(file, assets, env, home, settings.maxChars);
  const conv: ConvRow = {
    id: threadId,
    status: "waiting",
    last_run_outcome: "unknown",
    last_activity_at: new Date(nowMs - BYPASS_WAIT_MS).toISOString(),
    pending_background_work: true,
    waiting_on: "external",
  };
  const ctx: EvalCtx = {
    threadId,
    conv,
    settings,
    resumeRefs: pendingResumeRefs(assets, nowMs),
    nowMs,
    nowIso,
  };
  const obs = observeExternal(plans, ctx);
  const plan = obs === undefined ? undefined : plans.find((entry) => entry.slug === obs.plan);
  if (obs === undefined || plan === undefined) return undefined;
  const itemId =
    plan.owner === threadId
      ? obs.item
      : observeExternal([linkedCandidate(plan, threadId)], ctx)?.item;
  return itemId !== undefined && isSafeItemId(itemId) ? itemId : undefined;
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

export async function runStopHookCli(
  args: readonly string[],
  env: Env,
  stdout: (text: string) => void = (text) => process.stdout.write(text),
  clock: () => number = Date.now,
): Promise<number> {
  const home = env.HOME ?? homedir();
  const cPath = countersPath(env, home);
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
  if (!isExternalOnlyWaiting(row)) return finish("quiet");
  const itemId = readyItemId(config.file, config.assets, env, home, threadId, nowMs, nowIso);
  if (itemId === undefined) return finish("quiet");
  recordOutcome(cPath, nowIso, "continuation");
  const decision = harness === "antigravity" ? "continue" : "block";
  stdout(
    JSON.stringify({
      decision,
      reason: `Ready work remains: ${itemId}. Continue with it before waiting.`,
    }) + "\n",
  );
  return 0;
}
