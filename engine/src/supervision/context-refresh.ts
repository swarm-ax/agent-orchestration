import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { runPlanCheck } from "../commands-plans/plan-check.ts";
import {
  evaluateContextBudget,
  readAntigravityTranscriptMetrics,
  readClaudeTranscriptMetrics,
  readCodexTranscriptMetrics,
  readEnvContextMetrics,
  type ContextMetrics,
} from "../context-budget/entry.ts";
import { budgetConfig, count, type RefreshHost } from "./context-refresh-config.ts";
import { liveRefusal, ownerContext } from "./context-refresh-gate.ts";
import { readRegular } from "./plans.ts";
import { countersPath } from "./stop-hook-counters.ts";

type Harness = "claude" | "codex" | "antigravity";

const readers = {
  antigravity: readAntigravityTranscriptMetrics,
  claude: readClaudeTranscriptMetrics,
  codex: readCodexTranscriptMetrics,
};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

type Signals = {
  thread?: string | undefined;
  transcript?: string | undefined;
  provider?: string | undefined;
  epoch?: string | undefined;
  turnsSinceRefresh?: number | undefined;
  harnessWarning: boolean;
  contextTokens?: number | undefined;
  contextWindow?: number | undefined;
  calls?: number | undefined;
  bytes?: number | undefined;
  runId?: string | undefined;
};

function identity(env: NodeJS.ProcessEnv, payload: Record<string, unknown>, harness?: Harness) {
  const provider = text(env.AO_CONTEXT_PROVIDER) ?? text(payload.provider) ?? harness;
  return {
    thread:
      text(env.T3CODE_THREAD_ID) ??
      text(env.CODEX_THREAD_ID) ??
      text(payload.session_id) ??
      text(payload.conversationId),
    transcript:
      text(env.AO_CONTEXT_TRANSCRIPT) ??
      text(payload.transcript_path) ??
      text(payload.transcriptPath),
    provider:
      provider ??
      (text(env.CODEX_THREAD_ID) !== undefined
        ? "codex"
        : text(env.CLAUDECODE) !== undefined
          ? "claude"
          : undefined),
    epoch: text(env.AO_CONTEXT_EPOCH) ?? text(payload.context_epoch),
  };
}

export function contextSignals(
  env: NodeJS.ProcessEnv,
  payload: Record<string, unknown> = {},
  harness?: Harness,
): Signals {
  const metrics = readEnvContextMetrics(env);
  return {
    ...identity(env, payload, harness),
    turnsSinceRefresh: count(env.AO_CONTEXT_TURNS) ?? count(payload.turns_since_refresh),
    harnessWarning:
      env.AO_CONTEXT_WARNING === "1" ||
      payload.harness_warning === true ||
      payload.reserve_warning === true ||
      payload.compaction_warning === true,
    contextTokens: metrics?.contextTokens ?? count(payload.context_tokens),
    contextWindow:
      metrics?.contextWindow ?? count(env.AO_CONTEXT_WINDOW) ?? count(payload.context_window),
    calls: count(env.AO_CONTEXT_CALLS) ?? count(payload.calls_since_refresh),
    bytes: count(env.AO_CONTEXT_BYTES) ?? count(payload.bytes_since_refresh),
    runId: text(env.AO_CONTEXT_RUN_ID) ?? text(payload.run_id),
  };
}

function readMetrics(signals: Signals) {
  if (signals.transcript === undefined) return undefined;
  switch (signals.provider) {
    case "claude":
    case "codex":
    case "antigravity":
      return readers[signals.provider](signals.transcript);
    case undefined:
    default:
      return undefined;
  }
}

const PLAN_LIMIT = 40 * 1024;
const PLAN_CHECK_ACTION =
  "action: run orch plan-check --multi-item on each owned plan and repair the reported issues";

function planReadAction(skip: string): string {
  return skip === `larger than ${PLAN_LIMIT} bytes`
    ? "action: move plan history to a linked file so each owned plan fits the 40 KiB capsule limit"
    : PLAN_CHECK_ACTION;
}

function checkedPlan(path: string, host: RefreshHost) {
  const before = readRegular(path, PLAN_LIMIT);
  if ("skip" in before) return planReadAction(before.skip);
  const checked = runPlanCheck([path, "--multi-item", "--plans-dir", dirname(path)], {
    ...host,
    repoRoot: host.cwd,
  });
  const after = readRegular(path, PLAN_LIMIT);
  if ("skip" in after) return planReadAction(after.skip);
  if (checked.status !== "handled" || checked.exitCode !== 0 || !before.bytes.equals(after.bytes))
    return PLAN_CHECK_ACTION;
  return { path, text: new TextDecoder("utf-8", { fatal: true }).decode(after.bytes) };
}

// The complete capsule is also the refresh marker. Publishing a hard link claims the epoch
// once across Board and Stop, and a process dying before publication leaves no partial marker.
function publishCapsule(path: string, capsule: string): boolean {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(join(dir, ".pending-"));
  const file = join(scratch, "capsule");
  try {
    writeFileSync(file, capsule, { flag: "wx", mode: 0o600 });
    linkSync(file, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function refreshAction(thread: string, path: string): string {
  const message = `Resume from the private context capsule at ${JSON.stringify(path)}. Read it locally and reload the live plans. Keep capsule contents out of shared logs.`;
  return (
    "action: t3_thread_send " +
    JSON.stringify({ threadId: thread, freshContext: true, mode: "queue", message })
  );
}

function checkBudget(host: RefreshHost, signals: Signals) {
  const { provider, harnessWarning, turnsSinceRefresh } = signals;
  const metrics = readMetrics(signals);
  const decision = evaluateContextBudget({
    provider,
    harnessWarning,
    turnsSinceRefresh,
    contextTokens: signals.contextTokens ?? metrics?.contextTokens,
    contextWindow: signals.contextWindow ?? metrics?.contextWindow,
    callsSinceRefresh: signals.calls ?? metrics?.callsSinceRefresh,
    bytesSinceRefresh: signals.bytes ?? metrics?.bytesSinceRefresh,
    config: harnessWarning ? undefined : budgetConfig(host),
  });
  return { decision, metrics };
}

export type ContextRefresh = { action: string; prepared: boolean };

const advisory = (action: string): ContextRefresh => ({ action, prepared: false });

function refreshOffset(metrics: ContextMetrics | undefined): number {
  if (metrics?.bytesSinceRefresh === undefined) return 0;
  return (metrics.transcriptBytes ?? 0) - metrics.bytesSinceRefresh;
}

function markerPath(host: RefreshHost, signals: Signals, offset: number): string {
  const epoch =
    signals.epoch ?? (signals.transcript !== undefined ? [signals.transcript, offset] : null);
  const key = createHash("sha256")
    .update(JSON.stringify([signals.thread, epoch]))
    .digest("hex");
  return join(dirname(countersPath(host.env, host.home)), "context-refresh", key + ".json");
}

export function prepareContextRefresh(
  host: RefreshHost,
  signals: Signals,
  ownedPlans: () => readonly string[],
  now: string,
  live: () => string | undefined = () => liveRefusal(host),
): ContextRefresh | undefined {
  // Opt-in gate for every caller. It comes first so that a disabled refresh touches nothing.
  if (host.env.AO_CONTEXT_AUTO_REFRESH !== "on") return undefined;
  const { thread, transcript, harnessWarning, turnsSinceRefresh } = signals;
  if (thread === undefined) return undefined;
  if (
    !harnessWarning &&
    signals.contextTokens === undefined &&
    transcript === undefined &&
    turnsSinceRefresh === undefined &&
    signals.bytes === undefined
  )
    return undefined;
  try {
    const paths = [...new Set(ownedPlans())].sort();
    if (paths.length === 0) return undefined;
    const { decision, metrics } = checkBudget(host, signals);
    if (decision.action !== "refresh")
      return metrics?.warning === undefined ? undefined : advisory(metrics.warning);
    const path = markerPath(host, signals, refreshOffset(metrics));
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return undefined;
    const owner = ownerContext(host, thread, basename(path, ".json"), live);
    if ("action" in owner) return advisory(owner.action);
    const plans = [];
    for (const planPath of paths) {
      const plan = checkedPlan(resolve(host.cwd, planPath), host);
      if (typeof plan === "string") return advisory(plan);
      plans.push(plan);
    }
    const capsule = {
      refresh: true,
      reason: decision.reason,
      at: now,
      thread,
      run_id: signals.runId ?? null,
      plans,
      owner_stream: owner.text,
    };
    return publishCapsule(path, JSON.stringify(capsule) + "\n")
      ? { action: refreshAction(thread, path), prepared: true }
      : undefined;
  } catch {
    return advisory(
      "action: check context preferences with orch check, validate owned plans with orch plan-check, and restore access to the local context-refresh state directory",
    );
  }
}
