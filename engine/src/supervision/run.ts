// The local all-plans tick a per-user timer runs: plans and the latest conversation snapshot
// in, claim state and informational envelopes out (files in state.ts). Advisory only: it never
// acts on a worker or a PR. Kill switch: AO_SUPERVISION=0. It runs only when
// `preferences.tick.sources` includes `local`; plans default to `<assets dir>/plans`.
import { dirname, join } from "node:path";

import { assetsPath, loadAssets } from "../core/assets.ts";
import { envelopes, type SupervisionEnvelope } from "./envelope.ts";
import { supervise } from "./evaluate.ts";
import type { Evaluation } from "./model.ts";
import { readPlans } from "./plans.ts";
import { claimDay, tickSettings } from "./settings.ts";
import { readSnapshot, type Snapshot } from "./snapshot.ts";
import { SNAPSHOT, readClaims, readText, record } from "./state.ts";
import { parseInstant } from "./text.ts";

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

type Inputs = { snapshot: Snapshot } & ReturnType<typeof readPlans> & {
    claimed: Record<string, string>;
  };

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
      claimed: readClaims(plansDir),
    };
  } catch {
    return { status: "error", action: "restore access to valid plan and conversation tick state" };
  }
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
  const notes = settings.sources.note === undefined ? [] : [settings.sources.note];
  if (!settings.local) {
    notes.push("tick.sources is llm; set preferences.tick.sources to local or auto to run it");
    return { status: "skipped", notes };
  }
  const now = parseInstant(options.now ?? new Date().toISOString());
  if (now === undefined) return { status: "error", action: "pass --now as an ISO timestamp" };
  const plansDir = options.plansDir ?? join(dirname(path), "plans");
  const day = claimDay(now.micros / 1000, settings.zone);
  const read = inputs(options, plansDir, settings.maxChars);
  if ("status" in read) return read;
  const result = supervise(
    {
      now: now.iso,
      day,
      plans: read.plans,
      threads: read.snapshot.threads,
      listing: read.snapshot.listing,
      claimed: read.claimed,
      stall: settings.stall,
      statePrefixes: settings.statePrefixes,
    },
    settings.sources,
  );
  if (result === undefined) return { status: "skipped", notes };
  const { evaluation, llmFallback } = result;
  const sent = envelopes(evaluation, day, Math.floor(now.micros / 1000));
  record(plansDir, sent, {
    days: evaluation.days,
    observed_at: now.iso,
    alerts: evaluation.alerts,
    decisions: evaluation.decisions,
    ...(llmFallback ? { fallback: "llm" } : {}),
  });
  const all = [...notes, ...read.snapshot.notes, ...read.notes];
  return { status: "ok", envelopes: sent, notes: all, evaluation };
}
