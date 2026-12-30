// `_approved_landing` and `project_landing` (B7a P8b, Part of #617).
import { truthy } from "../review/projection.ts";
import * as ar from "./approved-receipt.ts";
import * as ld from "./entry.ts";
import { manualQueue } from "./forge/queue-text.ts";

type Rec = Record<string, unknown>;
type FuMeta = { holdHours: number; followups: ar.Rows } | null;
type Dec = LandingDecisionProjection;
type Res = ApprovedLandingResult;
type FuArg = FollowupInputsResult & { approve: (a?: string) => Res };
export type LandingActionKind = "hold" | "done" | "land";
export type LandingDecisionProjection = Record<"pendingObligations" | "evidenceUsed", ar.Strs> & {
  reviewState: "held" | "settled" | "approved";
  budget: readonly [];
  typedNextAction: LandingActionKind;
  permission: boolean;
  attempt: ar.StrNull;
  exitCode: number;
};
export type FollowupTuple = readonly [ar.Row, string];
export type FollowupInputsResult = Record<"exposed" | "hold", unknown> & {
  catalog: ar.Cat;
  holdHours: number;
  allFollowups: ar.Rows;
  followups: readonly FollowupTuple[];
};
export type ApprovedLandingResult = { stop: ar.Stop; manualLand?: unknown } & Partial<{
  decision: Dec;
  exceptionGrant: string;
  revalidatedChainState: ar.ChainState;
}>;
type LandPol = ar.ReceiptPolicy &
  Pick<ar.MergeChainInput, "ledgerPath" | "repo" | "ref" | "now"> & {
    adapterAttestation: ld.JsonObject | null;
    targetPolicy: ar.Row;
  };
type LandEv = {
  rows: ar.Rows;
  ready: ar.Rows;
  chain: ar.Row | null;
  available: ar.Strs | null;
  catalog: ar.Cat;
  disclosureRows: ar.Rows;
  head: string;
};
export type ApprovedLandingInput = {
  a: ld.LandArgs;
  preflight: { clearing: boolean; prepared: ld.Prepared | null; policySource: ar.StrNull };
  policy: LandPol;
  evidence: LandEv;
  approval: Pick<ar.ReceiptEvidenceArg, "qualifying" | "ready" | "attested"> & { catalog: ar.Cat };
  waivedVerification?: unknown;
  evidenceRevision?: unknown;
  capRecovery?: ar.StrNull | undefined;
  capFinal?: ld.FinalRange | null | undefined;
};
export type FinishLandingCall = Record<"inputs" | "evidence", Rec> & {
  a: ld.LandArgs;
  prepared: ld.Prepared;
  repo: ar.StrNull;
  action: string;
  adapterAttestation: ld.JsonObject | null;
  decision: Dec;
};
type OptPorts = Partial<
  Record<"setLandingDecision" | "onPassed", (d: Dec) => void> &
    Pick<ar.MergeChainInput, "revalidatedChainState" | "setEvidenceRevision"> & {
      setGrant: (k: string, d: string) => void;
      onRevalidatedChainState: (s: ar.ChainState) => void;
      projectLanding: (rc: number, run: ar.StrNull, ok: boolean) => Dec;
      appendMergeChain: (i: ar.MergeChainInput) => ar.Stop | null;
      followupInputs: (c: ar.Cat) => FollowupInputsResult;
      followupDecision: (arg: FuArg) => Res;
    }
>;
export type ApprovedLandingPorts = OptPorts & {
  emit: (l: string) => void;
  defer: (r: ld.Reminder) => void;
  realpath: (p: string) => string;
  checkTarget: (h: string, cr: ar.StrNull, cf: ld.FinalRange | null) => ar.Stop | undefined;
  mergeChain: ar.MergeChainPorts;
  finishLanding: (c: FinishLandingCall) => ar.Stop;
};
type In = ApprovedLandingInput;
type Ports = ApprovedLandingPorts;
type Pay = ReturnType<typeof prepPayload>;

const okStop = (rc: number, action: ar.StrNull): ar.Stop => ({
  rc,
  action,
  recorded: null,
  lastReason: null,
});

/** `orch_gate_projection.project_landing`. */
export function projectLanding(rc: number, run: ar.StrNull = null, approved = false): Dec {
  const ok = rc === 0 && approved;
  const [reviewState, typedNextAction]: [Dec["reviewState"], LandingActionKind] =
    rc !== 0 ? ["held", "hold"] : ok ? ["approved", "land"] : ["settled", "done"];
  const a = { reviewState, pendingObligations: rc !== 0 ? ["landing"] : [], budget: [] as const };
  const b = { evidenceUsed: ok && truthy(run) ? [run as string] : [], typedNextAction };
  return { ...a, ...b, permission: ok, attempt: ok ? run : null, exitCode: rc };
}

function qualifyingRunId(q: In["approval"]["qualifying"]): unknown {
  return q !== null && "review" in q && truthy(q.review) ? (q.review["run_id"] ?? null) : null;
}

function prepPayload(inp: In, ports: Ports, ctx: readonly [ar.Cat, FuMeta, string, string | null]) {
  const [cat, fu, action, queueRef] = ctx;
  const { a, preflight: pf, policy: p, evidence: ev, approval: app } = inp;
  if (pf.prepared === null) {
    const qLines: string[] = [];
    if (queueRef !== null)
      manualQueue(queueRef, ev.head, p.targetPolicy["Land"], (l) => qLines.push(l));
    return { qLines, inputs: null, evidence: null };
  }
  const pA = { signal: p.signal, options: p.options, required: p.required };
  const pB = { legacyItem: p.legacyItem, parsed: p.parsed, assets: p.assets };
  const policy: ar.ReceiptPolicy = { ...pA, ...pB, queue: p.queue, harness: p.harness };
  const followups = fu === null ? null : { ...fu, landingAction: action };
  const inA = { a, policy, policySource: pf.policySource, available: ev.available };
  const inB = { catalog: cat, realpath: ports.realpath, followups };
  const evA = { qualifying: app.qualifying, ready: app.ready, attested: app.attested };
  const evB = { rows: ev.rows, waivedVerification: inp.waivedVerification, chain: ev.chain };
  const [inputs, evidence] = [
    ar.buildReceiptInputs({ ...inA, ...inB }),
    ar.buildReceiptEvidence({ ...evA, ...evB }),
  ];
  return { qLines: [] as string[], inputs, evidence };
}

function completeApproved(inp: In, ports: Ports, ctx: readonly [Dec, Pay, string]): Res {
  const [dec, pay, action] = ctx;
  const { a, preflight: pf, policy: p, evidence: ev } = inp;
  if (truthy(ev.chain)) {
    const { ledgerPath, repo, ref, now } = p;
    const { revalidatedChainState, setEvidenceRevision, defer } = ports;
    const cA = { a, ledgerPath, repo, ref, now, attempt: dec.attempt };
    const cB = { chain: ev.chain, head: ev.head, evidenceRevision: inp.evidenceRevision };
    const cC = { revalidatedChainState, setEvidenceRevision, defer };
    const ci: ar.MergeChainInput = { ...cA, ...cB, ...cC };
    const fn = ports.appendMergeChain;
    const ch = fn ? fn(ci) : ar.appendMergeChainChecked(ci, ports.mergeChain);
    if (ch !== null) return { stop: ch, decision: dec };
  }
  if (pf.prepared === null) {
    const manualLand = Object.hasOwn(p.targetPolicy, "Land") ? p.targetPolicy["Land"] : null;
    ports.onPassed?.(dec);
    if (p.queue) for (const l of pay.qLines) ports.emit(l);
    const tail = action.startsWith("land now") ? action.slice(8) : action;
    const act = p.queue ? "use the queue commands above" + tail : action;
    return {
      stop: Object.assign({}, okStop(dec.exitCode, act), { passed: true as const }),
      manualLand,
      decision: dec,
    };
  }
  const fA = { a, prepared: pf.prepared, repo: p.repo, action };
  const fB = { adapterAttestation: p.adapterAttestation, decision: dec };
  const fC = { inputs: pay.inputs as Rec, evidence: pay.evidence as Rec };
  return { stop: ports.finishLanding({ ...fA, ...fB, ...fC }), decision: dec };
}

/** `orch_landing_check._approved_landing`. */
export function approvedLanding(inp: In, ports: Ports): Res {
  const { a, preflight: pf, policy: p, evidence: ev, approval: app } = inp;
  const block = ar.missingAdjudicationsBlock(ev.disclosureRows, pf.prepared);
  if (block !== null) {
    const src = pf.prepared === null ? "supply --adapter or --forge-state to read it and " : "";
    const msg = `${ld.HOLD}add the Orchestrator adjudications block above to the PR body and ${src}rerun ${ld.landCheckCommand(a)}`;
    ports.emit(block);
    return { stop: ld.hold("adjudications", msg) };
  }
  const checkFu = a["risk"] === "high" || (pf.prepared !== null && p.required);
  const q = app.qualifying;
  const grant = q !== null && "exception" in q ? ld.fingerprint(q.exception as ld.Json) : undefined;
  if (grant !== undefined) ports.setGrant?.("exception", grant);
  const wrap = (r: Res): Res =>
    grant === undefined ? r : Object.assign({}, r, { exceptionGrant: grant });
  let [catalog, fuMeta]: [ar.Cat, FuMeta] = [app.catalog, null];

  const approve = (action = "land now"): Res => {
    const clr = `${ld.HOLD}no unscoped follow-up blocks this decision; rerun without --clear-followup`;
    if (pf.clearing) return wrap({ stop: ld.hold("followup-clear-missing", clr) });
    const tStop = ports.checkTarget(ev.head, inp.capRecovery ?? null, inp.capFinal ?? null);
    if (tStop !== undefined) return wrap({ stop: tStop });
    const run = qualifyingRunId(q);
    if (run !== null && typeof run !== "string")
      return wrap({
        stop: ld.hold(
          "review",
          ld.HOLD + "repair the qualifying review run_id and rerun land-check",
        ),
      });
    if (truthy(a["_revalidate_only"])) {
      const state: ar.ChainState = [ev.chain, ev.head, run];
      ports.onRevalidatedChainState?.(state);
      return wrap({ stop: okStop(0, null), revalidatedChainState: state });
    }
    const manual = pf.prepared === null && p.queue;
    const queueRef = manual ? ld.optStr(a, "ref") : undefined;
    if (manual && queueRef === undefined)
      return wrap({ stop: ld.hold("review-identity", ld.HOLD + "rerun land-check with --ref") });
    const dec = (ports.projectLanding ?? projectLanding)(0, run, true);
    ports.setLandingDecision?.(dec);
    if (!dec.permission || dec.typedNextAction !== "land")
      return wrap({ stop: ld.hold("review", `${ld.HOLD}rerun land-check --plan`), decision: dec });
    const pay = prepPayload(inp, ports, [catalog, fuMeta, action, queueRef ?? null]);
    return wrap(completeApproved(inp, ports, [dec, pay, action]));
  };

  if (!checkFu) return approve();
  const unavailable = () =>
    wrap({ stop: ld.hold("review", ld.HOLD + "restore follow-up checks and rerun land-check") });
  if (!ports.followupInputs) return unavailable();
  const fu = ports.followupInputs(catalog);
  [catalog, fuMeta] = [
    fu.catalog,
    { holdHours: fu.holdHours, followups: fu.followups.map(([x]) => x) },
  ];
  if (fu.followups.length === 0 && (fu.hold === null || fu.hold === undefined)) return approve();
  if (!ports.followupDecision) return unavailable();
  const { exposed, hold, holdHours, allFollowups, followups } = fu;
  return ports.followupDecision({
    exposed,
    hold,
    catalog: fu.catalog,
    holdHours,
    allFollowups,
    followups,
    approve,
  });
}
