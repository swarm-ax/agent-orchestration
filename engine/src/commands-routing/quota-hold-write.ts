// The writes of a tracked `select` that waits: the resume follow-up of a quota hold, then the pending
// gate; an instance queue writes only the gate.
import { detectHarness, effectivePreference } from "../commands/assets/followups-actions.ts";
import { editFollowups } from "../commands/assets/followups-edit.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import type { Gate } from "./defer-gate-ports.ts";
import { prepareResumeFollowup } from "./defer-hold-io.ts";
import {
  precheckQuotaHold,
  recordQuotaGate,
  withQuotaHoldLocks,
  type QuotaHoldTarget,
} from "./quota-hold-locks.ts";
import type { QuotaHold } from "./quota-hold.ts";
import { precheckFollowupLock } from "./select-lock-preflight.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

type Written = {
  status: "in_place" | "recorded";
  line: string;
  gateNotes: string[];
};

function followupRefusal(
  assets: QuotaHoldTarget["assets"],
  env: RoutingEnv,
  stamp: string,
): string | undefined {
  const durability = effectivePreference(assets.map, "daemon.durability", detectHarness(env.env));
  if (durability !== undefined && durability !== "off" && durability !== "on")
    return "unmodeled daemon.durability";
  precheckFollowupLock(env);
  const checked = editFollowups(assets.text, stamp, () => {});
  if (checked.status === "ok") return undefined;
  return checked.status === "defer" ? checked.reason : checked.message;
}

function selectGate(
  { ref, repo, inputDigest }: QuotaHoldTarget,
  now: ReturnType<Gate["now"]>,
  retryAfter: string | null,
): Gate {
  return {
    gate: "select",
    label: ref,
    repo: () => repo,
    now: () => now,
    inputs: () => null,
    inputDigest,
    retryAfter,
    grants: new Map(),
  };
}

/** Runs every check that needs no lock, and returns the write of the gate. */
export function prepareInstanceQueue(target: QuotaHoldTarget, env: RoutingEnv): () => string[] {
  const { assets, capMarks } = target;
  const stamp = env.clock?.stamp ?? localStamp(new Date(target.nowMs));
  precheckQuotaHold(target, env, stamp);
  const hold = { reason: "queue_step", followups: [] };
  return () =>
    withQuotaHoldLocks(target, env, stamp, (real, now) =>
      recordQuotaGate(real, assets, env, capMarks, selectGate(target, now, null), hold),
    );
}

export function writeQuotaHold(target: QuotaHoldTarget, hold: QuotaHold, env: RoutingEnv): Written {
  const { assets, ref } = target;
  const { needs, after } = hold;
  const stamp = localStamp(new Date(target.nowMs));
  const refusal = followupRefusal(assets, env, stamp);
  if (refusal !== undefined) deferNow(refusal);
  const edit = prepareResumeFollowup(env, assets.map, assets.text, {
    ref,
    needs,
    after,
    stamp,
    onRecovery: true,
    argv: [],
    poolId: (id) => id,
  });
  return withQuotaHoldLocks(target, env, stamp, (real, now) => {
    edit.commit();
    const gateNotes = recordQuotaGate(
      real,
      edit.assets,
      env,
      target.capMarks,
      selectGate(target, now, after ?? null),
      { reason: "hold", followups: after === undefined ? [] : edit.followups },
    );
    return { status: edit.inPlace ? "in_place" : "recorded", line: edit.line, gateNotes };
  });
}
