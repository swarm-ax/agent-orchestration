// B7a P9a: Check #62 nodeLandingPrecheck, P8b createRevalidatedChainState, nodeMergeChainPorts (#617).
import { statSync } from "node:fs";

import { Defer } from "../review/report-text.ts";
import type { CompositorPorts } from "./entry-p8.ts";
import type { ChainState, MergeChainPorts, Row } from "./entry-p8b.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import { finishPlan } from "./forge/finish-plan.ts";
import { oneCallPlan } from "./forge/once-plan.ts";
import * as ne from "./node-execution.ts";
import * as nf from "./node-forge.ts";

/** Check #62 (P8a follow-up): defers router/plan/command checks BEFORE `MKDIR`/`LOCKFILE`. */
export function nodeLandingPrecheck(
  o: nf.NodeLandingEnv,
  getFin?: (a: ld.LandArgs, pre: { prepared: NonNullable<unknown> }) => f.FinishInput | null,
): NonNullable<CompositorPorts["precheck"]> {
  return ([a, pre, pol]) => {
    nf.minimalIdentityRouter(pol.assets, pol.repo);
    const fin = pre.prepared !== null && getFin ? getFin(a, { prepared: pre.prepared }) : null;
    if (pre.prepared === null || fin === null) return;
    const ports = ne.nodeFinishPorts(o, a, { decided: "", read: () => "" });
    const current = f.toPy(pre.prepared.state) as f.PyObject;
    if (ld.oneCall(a)) {
      const { inputs, attestation, admission } = fin;
      oneCallPlan(ports.oneCall, a, {
        current,
        useQueue: inputs["enqueue"] === true,
        attestation,
        inputs,
        admission,
      });
      f.landingRetry(a, new f.LandingRetry("changed before"));
      f.landingRetry(a, new f.LandingRetry(""));
      return;
    }
    const saved = pre.prepared.saved ? (f.toPy(pre.prepared.saved) as f.PyObject) : null;
    const plan = finishPlan(
      ports,
      a,
      { item: pre.prepared.item, current, coordinates: [], saved },
      fin,
    );
    if (plan.useQueue && typeof plan.regime !== "string")
      throw new Defer("non-text merge_queue_checks");
    if (a["receipt"] !== undefined && a["receipt"] !== null) f.freshReceipt(a);
    f.statusCommand(a);
    ld.landCheckCommand(a);
    f.landingRetry(a, new f.LandingRetry(""));
  };
}

export type RevalidatedChainTracker = {
  readonly onRevalidatedChainState: (state: ChainState) => void;
  readonly revalidatedChainState: () => ChainState | null;
};

/** P8b follow-up: bridges `onRevalidatedChainState` to `revalidatedChainState` for merge-chain. */
export function createRevalidatedChainState(a: Record<string, unknown>): RevalidatedChainTracker {
  let latest: ChainState | null = null;
  return {
    onRevalidatedChainState: (s: ChainState): void => {
      latest = s;
      a["_revalidated_chain_state"] = s;
    },
    revalidatedChainState: (): ChainState | null => latest,
  };
}

/** Real Node `MergeChainPorts` for `appendMergeChainChecked` (P8b). */
export function nodeMergeChainPorts(
  o: nf.NodeLandingEnv,
  appendLedger: (ledgerPath: string, entry: Row, keys: readonly string[]) => void,
  rc?: {
    readonly a?: Record<string, unknown>;
    readonly recheckPorts?: f.RecheckPorts;
    readonly ledgerPath?: string;
  },
): MergeChainPorts {
  const [files, locks] = [f.nodeStateFiles(o.cwd), f.nodeLocks({ ...nf.nodeClock({ ...o }) })];
  return {
    realpath: (p) => files.realpath(f.expandUser(p, o.env)),
    makedirs: (d) => files.makedirs(d),
    lock: (lp, w) => {
      const work = (): number => {
        w();
        return 0;
      };
      if (rc?.recheckPorts) rc.recheckPorts.lock<number>(undefined, work);
      else locks.lock<number>(lp, work);
    },
    recheck: (_lp, dl, s) => f.recheckLedger(rc?.a ?? {}, rc?.recheckPorts, dl ?? undefined, s),
    appendLedger,
    ledgerRevision: () => {
      const lp = rc?.ledgerPath;
      const i = lp !== undefined && lp !== "" ? statSync(lp, { throwIfNoEntry: false }) : undefined;
      return i === undefined ? null : [i.ino, i.size, i.mtimeMs];
    },
  };
}
