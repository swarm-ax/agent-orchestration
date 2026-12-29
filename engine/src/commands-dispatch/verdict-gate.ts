import {
  gatePorts,
  GATE_RECORD_WARNING,
  parseGateStamp,
  recordGate,
} from "../commands-routing/defer-gate-io.ts";
import { checkGateWrite } from "../commands-routing/defer-write-checks.ts";
import type { PyJson } from "../commands/landing/forge/py-json.ts";
import type { Gate } from "../commands/ledger/gate-state.ts";
import type { ReviewsLockBudget } from "../commands/review/reviews-lock.ts";
import { readRegularFile } from "../regular-file.ts";
import { deferNow, type DispatchEnv } from "./result.ts";
import { precheckDispatchGate, requireNoHold } from "./verdict-holds.ts";
import type { ReadyAttempt } from "./verdict-write.ts";

/** Called with the reviews lock held. An existing index also takes the shared gate lock. */
export function commitDispatchGate(
  { accepted, plan }: ReadyAttempt,
  env: DispatchEnv & { lockBudget: ReviewsLockBudget },
  bind: () => boolean,
  beforeGateLock?: () => void,
): string[] | undefined {
  const { assets, assetsPath, view } = accepted;
  const { repo, ref } = plan.subject;
  const exists = precheckDispatchGate(view.real, repo, ref);
  const { hold } = plan.settings;
  if (hold === undefined && (!exists || plan.settings.missing.length > 0))
    return bind() ? [] : undefined;
  if (hold !== undefined) checkGateWrite(view.real, `${view.real}.gates.json`);

  const now = parseGateStamp(plan.now);
  const notes: string[] = [];
  const ports = gatePorts(
    view.real,
    { map: assets, text: readRegularFile(assetsPath, "utf8") },
    env.cwd,
    env.env ?? deferNow("no environment"),
    notes,
  );
  // recordGate normally polls tryLock on a separate deadline. Spend the command's
  // remaining wait here instead, before recordGate can bind or update the index.
  ports.locks = {
    ...ports.locks,
    tryLock: (path, work) => {
      beforeGateLock?.();
      return { value: env.lockBudget.lock(path, work) };
    },
  };
  const state = { bound: false };
  const gate: Gate = {
    gate: "dispatch-check",
    label: ref,
    repo: () => repo,
    now: () => now,
    inputs: () => null,
    inputDigest: hold?.digest,
    retryAfter: null,
    grants: new Map<string, PyJson>(),
    manual: undefined,
  };
  try {
    recordGate(
      { ...ports, checkIndex: (index) => requireNoHold(index, repo, ref) },
      gate,
      hold === undefined ? null : { reason: hold.reason },
      () => (state.bound = bind()),
    );
  } catch (error) {
    if (!state.bound) throw error;
    notes.push(GATE_RECORD_WARNING);
  }
  return state.bound ? notes : undefined;
}
