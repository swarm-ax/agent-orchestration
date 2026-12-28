import { readFileSync } from "node:fs";

import {
  deferGatePorts,
  GATE_RECORD_WARNING,
  parseGateStamp,
  recordGate,
} from "../commands-routing/defer-gate-io.ts";
import { deferNow, type DispatchEnv } from "./result.ts";
import { precheckDispatchGate, requireNoHold } from "./verdict-holds.ts";
import type { ReadyAttempt } from "./verdict-write.ts";

/** Called with the reviews lock held. An existing index also takes the shared gate lock. */
export function commitDispatchGate(
  { accepted, plan }: ReadyAttempt,
  env: DispatchEnv,
  bind: () => boolean,
  beforeGateLock?: () => void,
): string[] | undefined {
  const { assets, assetsPath, view } = accepted;
  const { repo, ref } = plan.subject;
  const exists = precheckDispatchGate(view.real, repo, ref);
  if (!exists || plan.settings.missing.length > 0) return bind() ? [] : undefined;

  const now = parseGateStamp(plan.now);
  const notes: string[] = [];
  const ports = deferGatePorts(
    view.real,
    { map: assets, text: readFileSync(assetsPath, "utf8") },
    { ...env, env: env.env ?? deferNow("no environment") },
    notes,
    beforeGateLock,
  );
  const state = { bound: false };
  try {
    recordGate(
      { ...ports, checkIndex: (index) => requireNoHold(index, repo, ref) },
      {
        gate: "dispatch-check",
        label: ref,
        repo: () => repo,
        now: () => now,
        inputs: () => null,
        retryAfter: null,
        grants: new Map(),
      },
      null,
      () => (state.bound = bind()),
    );
  } catch (error) {
    if (!state.bound) throw error;
    notes.push(GATE_RECORD_WARNING);
  }
  return state.bound ? notes : undefined;
}
