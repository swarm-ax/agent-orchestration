// The local all-plans tick a per-user timer runs: plans and the latest conversation snapshot
// in, claim state and informational envelopes out (files, lock and delivery in state.ts).
// Advisory only: it never acts on a worker or a PR. Kill switch: AO_SUPERVISION=0. It runs only
// when `preferences.tick.sources` includes `local`; plans default to `<assets dir>/plans`, and a
// missing plans dir is a note. One tick runs at a time: a tick that finds the lock held by a live
// tick is skipped without a note. A quiet tick (nothing sent, nothing pending, the same claims, no
// fallback before or now) writes nothing. An unparsed plan records the LLM fallback. A plans dir
// the lock cannot be created in is an error with its repair, not a crash.
import { dirname, join } from "node:path";

import { assetsPath, loadAssets } from "../core/assets.ts";
import { envelopes, type SupervisionEnvelope } from "./envelope.ts";
import { supervise } from "./evaluate.ts";
import type { Evaluation } from "./model.ts";
import { readPlans } from "./plans.ts";
import { claimDay, tickSettings } from "./settings.ts";
import { readSnapshot, type Snapshot } from "./snapshot.ts";
import {
  SNAPSHOT,
  deliver,
  readClaims,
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

type Inputs = { snapshot: Snapshot } & ReturnType<typeof readPlans> & { claims: Claims };

function inputs(options: TickOptions, plansDir: string, maxChars: number): Inputs | TickResult {
  let snapshot: Snapshot;
  try {
    const text = readText(options.snapshot ?? join(plansDir, SNAPSHOT)) ?? '{"threads": []}';
    snapshot = readSnapshot(JSON.parse(text) as unknown, maxChars);
  } catch {
    return { status: "error", action: "provide readable conversation snapshot JSON" };
  }
  try {
    return {
      snapshot,
      ...readPlans(plansDir, maxChars, options.home),
      claims: readClaims(plansDir),
    };
  } catch {
    return { status: "error", action: "restore access to valid plan and conversation tick state" };
  }
}

type Settings = ReturnType<typeof tickSettings>;

const canonical = (days: Record<string, string>): string =>
  JSON.stringify(Object.entries(days).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Read, evaluate, deliver and record, under the tick lock. */
function tick(
  options: TickOptions,
  settings: Settings,
  plansDir: string,
  now: Instant,
): TickResult {
  const notes = [...settings.notes];
  const day = claimDay(now.micros / 1000, settings.zone);
  const read = inputs(options, plansDir, settings.maxChars);
  if ("status" in read) return read;
  const all = [...notes, ...read.snapshot.notes, ...read.notes];
  const result = supervise(
    {
      now: now.iso,
      day,
      plans: read.plans,
      threads: read.snapshot.threads,
      listing: read.snapshot.listing,
      claimed: read.claims.days,
      stall: settings.stall,
      statePrefixes: settings.statePrefixes,
      unparsed: read.unparsed,
    },
    settings.sources,
  );
  if (result === undefined) return { status: "skipped", notes };
  const { evaluation, llmFallback } = result;
  const sent = envelopes(evaluation, day, Math.floor(now.micros / 1000));
  const lines = sent.map((envelope) => JSON.stringify(envelope));
  const record = {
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
      writeState(plansDir, { ...record, pending: lines });
      deliver(plansDir, lines, settings.outboxBytes);
    }
    if (changed || read.claims.pending.length > 0) writeState(plansDir, { ...record, pending: [] });
  } catch {
    return {
      status: "error",
      action: `restore write access to regular state files in ${plansDir}`,
    };
  }
  return { status: "ok", envelopes: sent, notes: all, evaluation };
}

export function runLocalTick(options: TickOptions): TickResult {
  if (options.env.AO_SUPERVISION === "0") return { status: "disabled" };
  const path = options.assets ?? assetsPath(options.env, options.home);
  const loaded = loadAssets(path, (file) => {
    const text = readText(file);
    return text === undefined ? undefined : new TextEncoder().encode(text);
  });
  if (!loaded.ok) return { status: "error", action: loaded.message };
  const settings = tickSettings(loaded.assets);
  const notes = [...settings.notes];
  if (!settings.local) {
    notes.push("tick.sources is llm; set preferences.tick.sources to local or auto to run it");
    return { status: "skipped", notes };
  }
  const now = parseInstant(options.now ?? new Date().toISOString());
  if (now === undefined) return { status: "error", action: "pass --now as an ISO timestamp" };
  const plansDir = options.plansDir ?? join(dirname(path), "plans");
  const result = underLock(plansDir, () => tick(options, settings, plansDir, now));
  if (result === "busy") return { status: "skipped", notes: [] };
  if (result === "unwritable") {
    const action = `make ${plansDir} a writable directory; the tick keeps its lock and state there`;
    return { status: "error", action };
  }
  if (result !== "missing") return result;
  notes.push(`plans dir ${plansDir} does not exist; create it or pass --plans-dir`);
  return { status: "skipped", notes };
}
