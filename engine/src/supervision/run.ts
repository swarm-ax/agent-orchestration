// The local all-plans tick a per-user timer runs: plans and the latest conversation snapshot
// in, claim state and informational envelopes out (files, lock and delivery in state.ts).
// Advisory only: it never acts on a worker or a PR. Kill switch: AO_SUPERVISION=0. It runs only
// when `preferences.tick.sources` includes `local`; plans default to `<assets dir>/plans`, and a
// missing plans dir is a note. One tick runs at a time: a tick that finds the lock held by a live
// tick is skipped without a note. A quiet tick (nothing sent, nothing pending, the same claims, no
// fallback before or now) writes nothing. An unparsed plan records the LLM fallback. A plans dir
// the lock cannot be created in is an error with its repair, not a crash. The steps (prepare,
// readInputs, evaluateDir, record) are shared with the fleet supervisor in supervise.ts.
import { dirname, join } from "node:path";

import { assetsPath, loadAssets } from "../core/assets.ts";
import { envelopes, type SupervisionEnvelope } from "./envelope.ts";
import { supervise, type Supervision } from "./evaluate.ts";
import type { Evaluation, PlanInput } from "./model.ts";
import { readPlans } from "./plans.ts";
import { claimDay, hasAvailableProvider, pendingResumeRefs, tickSettings } from "./settings.ts";
import { readSnapshot, type Snapshot } from "./snapshot.ts";
import {
  SNAPSHOT,
  deliver,
  readClaims,
  readPlain,
  readText,
  underLock,
  writeState,
  type Claims,
} from "./state.ts";
import { parseInstant, type Instant } from "./text.ts";

export interface TickOptions {
  assets?: string;
  plansDir?: string;
  snapshot?: string;
  now?: string;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
}

export type TickResult =
  | { status: "disabled" }
  | { status: "skipped"; notes: string[] }
  | { status: "error"; action: string }
  | { status: "ok"; envelopes: SupervisionEnvelope[]; notes: string[]; evaluation: Evaluation };

interface PlanSet {
  plans: PlanInput[];
  notes: string[];
  unparsed: string[];
}

export type Inputs = { snapshot: Snapshot; claims: Claims } & PlanSet;

/** The snapshot (`snapshot`, else the plans dir's), the plans `plans` reads, and the claims. */
export function readInputs(
  plansDir: string,
  snapshot: string | undefined,
  maxChars: number,
  plans: () => PlanSet,
): Inputs | { status: "error"; action: string } {
  let read: Snapshot;
  try {
    const text = readPlain(snapshot ?? join(plansDir, SNAPSHOT)) ?? '{"threads": []}';
    read = readSnapshot(JSON.parse(text) as unknown, maxChars);
  } catch {
    return { status: "error", action: "provide readable conversation snapshot JSON" };
  }
  try {
    return { snapshot: read, ...plans(), claims: readClaims(plansDir) };
  } catch {
    return { status: "error", action: "restore access to valid plan and conversation tick state" };
  }
}

type Settings = ReturnType<typeof tickSettings>;

export function evaluateDir(
  read: Inputs,
  settings: Settings,
  now: Instant,
  assets?: Parameters<typeof hasAvailableProvider>[0],
  fleetOwnedThreads?: ReadonlySet<string>,
): Supervision | undefined {
  return supervise(
    {
      now: now.iso,
      day: claimDay(now.micros / 1000, settings.zone),
      plans: read.plans,
      threads: read.snapshot.threads,
      listing: read.snapshot.listing,
      claimed: read.claims.days,
      stall: settings.stall,
      statePrefixes: settings.statePrefixes,
      unparsed: read.unparsed,
      hasAvailableProvider:
        assets === undefined ? false : hasAvailableProvider(assets, now.micros / 1000),
      resumeRefs: assets === undefined ? new Set() : pendingResumeRefs(assets, now.micros / 1000),
      ...(fleetOwnedThreads === undefined ? {} : { fleetOwnedThreads }),
    },
    settings.sources,
  );
}

const canonical = (days: Record<string, string>): string =>
  JSON.stringify(Object.entries(days).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * Deliver the envelopes `keep` selects and record the claims: pending first, then the outbox,
 * then the state without pending (see state.ts). A quiet tick writes nothing.
 */
export function record(
  plansDir: string,
  read: Inputs,
  result: Supervision,
  settings: Settings,
  now: Instant,
  keep: (envelope: SupervisionEnvelope) => boolean,
): { sent: SupervisionEnvelope[] } | { status: "error"; action: string } {
  const { evaluation, llmFallback } = result;
  const day = claimDay(now.micros / 1000, settings.zone);
  const sent = envelopes(evaluation, day, Math.floor(now.micros / 1000)).filter(keep);
  const lines = sent.map((envelope) => JSON.stringify(envelope));
  const state = {
    days: evaluation.days,
    observed_at: now.iso,
    alerts: evaluation.alerts,
    decisions: evaluation.decisions,
    ...(llmFallback ? { fallback: "llm" } : {}),
  };
  const same = canonical(evaluation.days) === canonical(read.claims.days);
  const changed = sent.length > 0 || !same || llmFallback || read.claims.fallback;
  try {
    deliver(plansDir, read.claims.pending, settings.outboxBytes);
    if (sent.length > 0) {
      writeState(plansDir, { ...state, pending: lines });
      deliver(plansDir, lines, settings.outboxBytes);
    }
    if (changed || read.claims.pending.length > 0) writeState(plansDir, { ...state, pending: [] });
  } catch {
    return {
      status: "error",
      action: `restore write access to regular state files in ${plansDir}`,
    };
  }
  return { sent };
}

/** Read, evaluate, deliver and record, under the tick lock. */
function tick(
  options: TickOptions,
  settings: Settings,
  plansDir: string,
  now: Instant,
  assets?: Parameters<typeof hasAvailableProvider>[0],
): TickResult {
  const notes = [...settings.notes];
  const read = readInputs(plansDir, options.snapshot, settings.maxChars, () =>
    readPlans(plansDir, settings.maxChars, options.home),
  );
  if ("status" in read) return read;
  const result = evaluateDir(read, settings, now, assets);
  if (result === undefined) return { status: "skipped", notes };
  const done = record(plansDir, read, result, settings, now, () => true);
  if ("status" in done) return done;
  const all = [...notes, ...read.snapshot.notes, ...read.notes];
  return { status: "ok", envelopes: done.sent, notes: all, evaluation: result.evaluation };
}

export interface Ready {
  path: string;
  assets: Parameters<typeof tickSettings>[0];
  settings: Settings;
  /** `--now` or the clock; undefined when `--now` is not an ISO timestamp. */
  now: Instant | undefined;
}

export const LLM_ONLY =
  "tick.sources is llm; set preferences.tick.sources to local or auto to run it";

/** The kill switch, assets.yaml and the clock, shared by the tick and the fleet supervisor. */
export function prepare(options: TickOptions): Ready | TickResult {
  if (options.env.AO_SUPERVISION === "0") return { status: "disabled" };
  const path = options.assets ?? assetsPath(options.env, options.home);
  const loaded = loadAssets(path, (file) => {
    const text = readText(file);
    return text === undefined ? undefined : new TextEncoder().encode(text);
  });
  if (!loaded.ok) return { status: "error", action: loaded.message };
  const now = parseInstant(options.now ?? new Date().toISOString());
  return { path, assets: loaded.assets, settings: tickSettings(loaded.assets), now };
}

/** S2a's tick of one plans dir (`--plans-dir`, else `<assets dir>/plans`). */
export function localTick(options: TickOptions, ready: Ready): TickResult {
  const { settings, now, path } = ready;
  const notes = [...settings.notes];
  if (!settings.local) return { status: "skipped", notes: [...notes, LLM_ONLY] };
  if (now === undefined) return { status: "error", action: "pass --now as an ISO timestamp" };
  const plansDir = options.plansDir ?? join(dirname(path), "plans");
  const result = underLock(plansDir, () => tick(options, settings, plansDir, now, ready.assets));
  if (result === "busy") return { status: "skipped", notes: [] };
  if (result === "unwritable") {
    const action = `make ${plansDir} a writable directory; the tick keeps its lock and state there`;
    return { status: "error", action };
  }
  if (result !== "missing") return result;
  notes.push(`plans dir ${plansDir} does not exist; create it or pass --plans-dir`);
  return { status: "skipped", notes };
}

export function runLocalTick(options: TickOptions): TickResult {
  const ready = prepare(options);
  return "status" in ready ? ready : localTick(options, ready);
}
