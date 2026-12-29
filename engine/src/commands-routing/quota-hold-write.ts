// The writes of a tracked quota hold: the resume follow-up, then the pending gate.
import { detectHarness, effectivePreference } from "../commands/assets/followups-actions.ts";
import { editFollowups } from "../commands/assets/followups-edit.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { prepareResumeFollowup } from "./defer-hold-io.ts";
import { recordQuotaGate, withQuotaHoldLocks, type QuotaHoldTarget } from "./quota-hold-locks.ts";
import type { QuotaHold } from "./quota-hold.ts";
import { precheckFollowupLock } from "./select-lock-preflight.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

type Written = Pick<ReturnType<typeof recordResumeFollowup>, "status" | "line"> & {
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

export function writeQuotaHold(target: QuotaHoldTarget, hold: QuotaHold, env: RoutingEnv): Written {
  const { assets, ref, repo, inputDigest } = target;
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
      {
        gate: "select",
        label: ref,
        repo: () => repo,
        now: () => now,
        inputs: () => null,
        inputDigest,
        retryAfter: after ?? null,
        grants: new Map(),
      },
      { reason: "hold", followups: after === undefined ? [] : edit.followups },
    );
    return { status: edit.inPlace ? "in_place" : "recorded", line: edit.line, gateNotes };
  });
}
