// The writes of a tracked quota hold: the resume follow-up, then the pending gate.
import { detectHarness, effectivePreference } from "../commands/assets/followups-actions.ts";
import { editFollowups } from "../commands/assets/followups-edit.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { recordResumeFollowup } from "./defer-hold-io.ts";
import { recordQuotaGate, withQuotaHoldLocks, type QuotaHoldTarget } from "./quota-hold-locks.ts";
import type { QuotaHold } from "./quota-hold.ts";
import { precheckFollowupLock } from "./select-lock-preflight.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

type Written = Pick<ReturnType<typeof recordResumeFollowup>, "status" | "line"> & {
  gateNotes: string[];
};

function checkFollowup(assets: QuotaHoldTarget["assets"], env: RoutingEnv, stamp: string): void {
  const durability = effectivePreference(assets.map, "daemon.durability", detectHarness(env.env));
  if (durability !== undefined && durability !== "off" && durability !== "on")
    deferNow("unmodeled daemon.durability");
  precheckFollowupLock(env);
  const checked = editFollowups(assets.text, stamp, () => {});
  if (checked.status !== "ok")
    deferNow(checked.status === "defer" ? checked.reason : checked.message);
}

export function writeQuotaHold(target: QuotaHoldTarget, hold: QuotaHold, env: RoutingEnv): Written {
  const { assets, ref, repo, inputDigest } = target;
  const { needs, after } = hold;
  const stamp = localStamp(new Date(target.nowMs));
  checkFollowup(assets, env, stamp);
  return withQuotaHoldLocks(target, env, stamp, (real, now) => {
    const written = recordResumeFollowup(
      env,
      assets.map,
      assets.text,
      ref,
      needs,
      after,
      true,
      stamp,
      [],
    );
    const gateNotes = recordQuotaGate(
      real,
      written.assets,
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
      { reason: "hold", followups: after === undefined ? [] : written.followups },
    );
    return { status: written.status, line: written.line, gateNotes };
  });
}
