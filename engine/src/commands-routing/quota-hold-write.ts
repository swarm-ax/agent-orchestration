// The writes of a tracked quota hold: the resume follow-up, then the pending gate.
import { realpathSync } from "node:fs";

import { localStamp } from "../commands/ledger/clock.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import { precheckGate } from "./defer-gate-io.ts";
import { deferGatePorts, GATE_RECORD_WARNING, recordGate } from "./defer-gate-ports.ts";
import { recordResumeFollowup } from "./defer-hold-io.ts";
import type { HoldInputs } from "./quota-hold-inputs.ts";
import type { QuotaHold } from "./quota-hold.ts";
import { lockBudget, type RoutingEnv } from "./types.ts";

type Target = HoldInputs & {
  ledger: string;
  ref: string;
  runId: string | undefined;
  nowMs: number;
  capMarks: readonly string[] | undefined;
  /** Raises when the host changed since it was read. */
  verify: () => void;
};

type Written = Pick<ReturnType<typeof recordResumeFollowup>, "status" | "line"> & {
  gateNotes: string[];
};

/** Nothing may defer once the follow-up is written. */
export function writeQuotaHold(target: Target, hold: QuotaHold, env: RoutingEnv): Written {
  const { ledger, ref, repo, assets, inputDigest } = target;
  const { needs, after } = hold;
  const stamp = localStamp(new Date(target.nowMs));
  const write = (): Written => {
    const now = precheckGate({ ledger, assets, env, ref, repo }, stamp);
    target.verify();
    const { map, text } = assets;
    const written = recordResumeFollowup(env, map, text, ref, needs, after, true, stamp, []);
    const gateNotes: string[] = [];
    try {
      recordGate(
        deferGatePorts(ledger, written.assets, env, gateNotes, target.capMarks),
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
    } catch {
      gateNotes.push(GATE_RECORD_WARNING);
    }
    return { status: written.status, line: written.line, gateNotes };
  };
  // Python holds the reviews lock from the cap check on whenever the call names a run.
  return target.runId === undefined
    ? write()
    : underReviewsLock(realpathSync.native(ledger), lockBudget(env), write);
}
