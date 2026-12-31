import { loadCatalog, type Catalog } from "../../reviewer-selection/entry.ts";
export { observationOnly } from "../shared/observation-row.ts";
import * as rev from "../review/entry.ts";
import type * as p7a from "./entry-p7a.ts";
import type * as p8b from "./entry-p8b.ts";
import type * as p9a from "./entry-p9a.ts";
import type * as ld from "./entry.ts";
import type * as f from "./forge/entry.ts";
import type { ReadPlanAuthors } from "./plan-evidence.ts";
import { nonDeciding } from "./plan-identity.ts";
import type { PublishPlan } from "./plan-session.ts";
export type { Catalog };
type Row = rev.Row;
type Emit = (l: string) => void;
type Ns = Record<string, unknown>;
type JO = ld.JsonObject;
type Str = string | null;
type Assets = p7a.ApprovalPolicy["assets"];
export function loadCat<P extends PreSlice>(p: P, exists?: (path: string) => boolean): Catalog {
  const path = rev.catalogFile(p.catalogPath);
  return exists && !exists(path) ? new Map() : loadCatalog(path, p.assetsPath);
}
export function stopHold<G extends GateLike>(
  a: Ns,
  gt: G,
  s: ld.LandingStop,
  fb: string,
  em?: Emit,
): number {
  if (s.recovery !== undefined) a["_landing_recovery"] = s.recovery;
  if (s.withoutInputs) {
    delete gt.inputs;
    gt.setInputs?.(undefined);
  }
  if (s.gate) gt.repo = s.gate.repo;
  if (s.passed) {
    gt.recordPassed();
    if (s.action !== null) em?.(`action: ${s.action}`);
    return s.rc;
  }
  return gt.hold(s.lastReason ?? fb, s.action, s.recorded !== null, em);
}

export type GateLike = {
  repo?: Str;
  inputs?: Ns;
  setInputs?: (inputs: Ns | undefined) => void;
  planAdvice?: (action: string, steps: readonly string[]) => void;
  landingDecision: unknown;
  deferReminder: (fn: () => string | readonly string[] | null, prefix?: string) => void;
  hold: (
    r: string,
    act?: Str,
    rec?: boolean,
    em?: Emit,
    detail?: string,
    followups?: readonly f.PyObject[],
  ) => number;
  recordPassed: () => void;
};
export type PreSlice = Record<"repoDir" | "assetsPath" | "catalogPath" | "ledgerPath", string> & {
  closing?: f.ClosingPorts;
  gate: GateLike;
  replay: ld.LandArgs;
  clearing: boolean;
  li: ld.LandingInputs;
  prepared: (ld.Prepared & { saved?: JO | null }) | null;
  landingPreflight: f.LandingPreflight | null;
  decidedAssets: f.DecidedAssets;
  assets: Assets;
  grants: Map<string, f.PyJson>;
  gateInputs: Ns;
  /** What the precheck planned before any effect: the follow-ups and the retro reminder. */
  followups?: { plan?: p8b.FollowupPlan; retro?: string | undefined };
};
export function resetGate(gate: GateLike, grants: Map<string, f.PyJson>): void {
  grants.clear();
  gate.landingDecision = null;
  gate.setInputs?.(undefined);
}
export const decidingEntries = (rc: RC, entries: readonly rev.Entry[]): readonly rev.Entry[] =>
  rc.planAuthors ? entries.filter(([, raw]) => !nonDeciding(raw)) : entries;
export type PolSlice = { ledgerPath: string; lp: ld.LandingPolicy; parsed: JO };
export type RC = {
  o: p9a.NodeLandingEnv;
  a: Ns;
  pre: PreSlice;
  pol: PolSlice;
  git: rev.Git;
  exec: NonNullable<p9a.NodeLandingEnv["exec"]>;
  recheck: f.RecheckPorts;
  appendMC: (lp: string, entry: Row, keys: readonly string[]) => void;
  entries?: readonly rev.Entry[];
  planRef?: string | undefined;
  planAuthors?: ReadPlanAuthors | undefined;
  publish?: PublishPlan | undefined;
  chainTracker?: p9a.RevalidatedChainTracker;
};

export { nameClaim, observeClaim, shortRefGuard } from "./ref-shadow.ts";
export { foreignRows } from "./foreign-row.ts";
export { localPlan, withoutPython } from "../shared/standalone.ts";
export { benignOwn, localScopeClaim } from "./standalone-rows.ts";
export { contributingScope, type ScopeContext } from "./contributing-scope.ts";
export { deferredFields } from "./review-fields.ts";
export { nonDeciding };
export { planSession, settledRounds, type PlanSession, type PublishPlan } from "./plan-session.ts";
