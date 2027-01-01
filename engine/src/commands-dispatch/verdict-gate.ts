import {
  gatePorts,
  GATE_RECORD_WARNING,
  parseGateStamp,
  precheckStrictGateIndex,
  recordGate,
} from "../commands-routing/defer-gate-io.ts";
import { checkGateWrite } from "../commands-routing/defer-write-checks.ts";
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import { gateLabel, gateRepoLabel } from "../commands/ledger/gate-rows.ts";
import type { Gate } from "../commands/ledger/gate-state.ts";
import type { StorageAssets } from "../commands/review/review-storage.ts";
import type { ReviewsLockBudget } from "../commands/review/reviews-lock.ts";
import { deferNow, type DispatchEnv } from "./result.ts";
import type { CheckedSettings } from "./settings-hold.ts";
import type { ReadyAttempt } from "./verdict-write.ts";

function dispatchGateHeld(index: PyObject, repo: string, ref: string): boolean {
  return index.has(`dispatch-check:${gateRepoLabel(repo)}/${gateLabel(ref)}`);
}

function precheckDispatchGate(
  real: string,
  repo: string,
  ref: string,
): { exists: boolean; held: boolean } {
  let held = false;
  const exists = precheckStrictGateIndex(`${real}.gates.json`, (index) => {
    held = dispatchGateHeld(index, repo, ref);
  });
  return { exists, held };
}

/** Plan dispatch still delegates matching holds to its Python admission path. */
export function precheckNoDispatchHold(real: string, repo: string, ref: string): boolean {
  const { exists, held } = precheckDispatchGate(real, repo, ref);
  if (held) deferNow("a held dispatch-check awaits resolution");
  return exists;
}

/** Admit a known resolution before any reviews or ledger lock can be created. */
export function prepareDispatchGate(
  { settings, fingerprint }: CheckedSettings,
  real: string,
  { repo, ref }: { repo: string; ref: string },
  final: boolean,
  binding?: ReadyAttempt["plan"]["bound"],
): { exists: boolean; resolution: string | null | undefined } {
  const { exists, held } = precheckDispatchGate(real, repo, ref);
  if (!held || settings.hold !== undefined || settings.missing.length > 0)
    return { exists, resolution: undefined };
  if (final || binding?.legacy === true)
    deferNow("held gate with a final review or legacy binding");
  checkGateWrite(real, `${real}.gates.json`);
  return {
    exists,
    resolution:
      settings.off === true ? null : (fingerprint?.() ?? deferNow("dispatch resolution inputs")),
  };
}

/** A hold writes the gate: defer before any lock when it cannot. Call after the read-only refusals. */
export function checkHeldGateWrite({ hold }: CheckedSettings["settings"], real: string): void {
  if (hold !== undefined) checkGateWrite(real, `${real}.gates.json`);
}

/** Called with the reviews lock held. An existing index also takes the shared gate lock. */
export function commitDispatchGate(
  { accepted, plan }: ReadyAttempt,
  storage: StorageAssets,
  env: DispatchEnv & { lockBudget: ReviewsLockBudget },
  bind: () => boolean,
  beforeGateLock?: () => void,
): string[] | undefined {
  const { view } = accepted;
  const { repo, ref } = plan.subject;
  const { exists } = precheckDispatchGate(view.real, repo, ref);
  const { hold } = plan.settings;
  const { resolution } = plan;
  if (hold === undefined && (!exists || plan.settings.missing.length > 0))
    return bind() ? [] : undefined;
  if (hold !== undefined || resolution !== undefined)
    checkGateWrite(view.real, `${view.real}.gates.json`);

  const now = parseGateStamp(plan.now);
  const notes: string[] = [];
  const ports = gatePorts(
    view.real,
    storage,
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
    inputDigest: hold?.digest ?? resolution ?? undefined,
    retryAfter: null,
    grants: new Map<string, PyJson>(),
    manual: plan.settings.off === true ? "override" : undefined,
  };
  try {
    recordGate(
      {
        ...ports,
        checkIndex: (index) => {
          if (hold === undefined && resolution === undefined && dispatchGateHeld(index, repo, ref))
            deferNow("a held dispatch-check awaits resolution");
        },
      },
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
