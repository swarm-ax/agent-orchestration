// Event-driven Stop hook (`orch hook stop`): reads the harness payload on stdin and prints ONE
// JSON line (always exit 0, fail-open). Checks the live snapshot, then reuses observe()'s
// ready-work rules for owned plans and their dispatch receipts.
// Coordinator-linked plans answer `{}` until a follow-up PR adds them.
import { homedir } from "node:os";

import { assetsPath, loadAssets } from "../core/assets.ts";
import { readStdin } from "../lifecycle-stdin.ts";
import { observe } from "./classify.ts";
import { canContinue, rowRefusal, SNAPSHOT_TIMEOUT_SECONDS } from "./context-refresh-gate.ts";
import { reservedItems, withReserved } from "./plans.ts";
import {
  hasAvailableProvider,
  pendingResumeRefs,
  supervisionSettings,
  tickSettings,
} from "./settings.ts";
import { threadSnapshot } from "./snapshot-command.ts";
import {
  countersPath,
  formatStatus,
  readBytes,
  recordOutcome,
  type Continuation,
} from "./stop-hook-counters.ts";
import { loadOwnedPlans, stopRefresh } from "./stop-hook-plans.ts";

const MAX_PAYLOAD_BYTES = 256 * 1024;
const BYPASS_WAIT_MS = 25 * 60_000;
const STOP_DECISION = { claude: "block", codex: "block", antigravity: "continue" } as const;
const STOP_TERMS = ["error", "cancel", "interrupt", "fail", "timeout", "abort"];

type Harness = "claude" | "codex" | "antigravity";
type Env = Readonly<Record<string, string | undefined>>;
type ObserveInput = Parameters<typeof observe>[0]["input"];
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

function loadSnapshotConfig(env: Env, home: string) {
  const file = assetsPath(env, home);
  const loaded = loadAssets(file, readBytes);
  if (!loaded.ok) return undefined;
  const { snapshot } = supervisionSettings(loaded.assets);
  if (snapshot.command === undefined || snapshot.invalid !== undefined) return undefined;
  return { file, assets: loaded.assets, snapshot };
}

function liveRow(
  config: ReturnType<typeof loadSnapshotConfig>,
  env: Env,
  threadId: string,
  clock: () => number,
) {
  return config === undefined
    ? "unknown"
    : threadSnapshot(config.snapshot, env, threadId, clock, SNAPSHOT_TIMEOUT_SECONDS);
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
  return runStopBoundary(parsed.harness, env, home, cPath, stdout, clock);
}

async function runStopBoundary(
  explicitHarness: Harness | undefined,
  env: Env,
  home: string,
  cPath: string,
  stdout: (text: string) => void,
  clock: () => number,
): Promise<number> {
  const nowMs = clock();
  const nowIso = new Date(nowMs).toISOString();
  const finish = (outcome: "fast_exit" | "snapshot_failure" | "quiet") => {
    recordOutcome(cPath, nowIso, outcome);
    stdout("{}\n");
    return 0;
  };
  if (env.AO_HOOK_STOP === "off") return finish("fast_exit");
  const payload = await readHookPayload();
  if (payload === undefined || isFastExitPayload(payload)) return finish("fast_exit");
  const harness = explicitHarness ?? inferHarness(payload, env);
  const threadId = env.T3CODE_THREAD_ID?.trim() ?? "";
  const config = threadId === "" ? undefined : loadSnapshotConfig(env, home);
  const eligible = config !== undefined && hasAvailableProvider(config.assets, nowMs);
  // A refresh needs the live row even when no provider is available for ready work.
  const wanted = eligible || env.AO_CONTEXT_AUTO_REFRESH === "on";
  const row = liveRow(wanted ? config : undefined, env, threadId, clock);
  const refresh = stopRefresh(env, home, payload, harness, nowIso, rowRefusal(row));
  if (refresh?.prepared === true) {
    recordOutcome(cPath, nowIso, "quiet");
    stdout(JSON.stringify({ decision: STOP_DECISION[harness], reason: refresh.action }) + "\n");
    return 0;
  }
  if (refresh !== undefined) process.stderr.write(refresh.action + "\n");
  if (config === undefined || !eligible) return finish("fast_exit");
  if (row === "unknown") return finish("snapshot_failure");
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

function inferHarness(payload: Record<string, unknown>, env: Env): Harness {
  if (Object.hasOwn(payload, "continuationActive")) return "antigravity";
  return (env.CODEX_THREAD_ID?.trim() ?? "") !== "" ? "codex" : "claude";
}
