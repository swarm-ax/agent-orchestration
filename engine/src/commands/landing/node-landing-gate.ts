import * as rh from "../review/node-round-helpers.ts";
import {
  forge as f,
  nodeGatePorts,
  parseStamp,
  recordGate,
  type Gate,
} from "../review/node-round-io.ts";
import type { CompositorGate } from "./compositor.ts";
import { gateKey, HOLD, repoAliases, repoKey, stop, type JsonObject } from "./entry.ts";
import { p9a, logRepo } from "./node-facts.ts";
import { stopHold, type GateLike, type PreSlice } from "./node-review-context.ts";
import type { RevApp } from "./node-reviews.ts";

type Env = p9a.NodeLandingEnv;
type Ns = Record<string, unknown>;
export type NodeGate = CompositorGate &
  GateLike & {
    setCheckoutRef: (ref: string) => string;
    pinPlanRepo: (repo: string | null) => void;
  };
const GATE_RECORD_WARNING =
  "note: gate telemetry could not be recorded; restore the local ledger and gate index";
const G0 = {
  lastReason: null as NodeGate["lastReason"],
  landingDecision: null as NodeGate["landingDecision"],
  protocolReminder: null as NodeGate["protocolReminder"],
};

export function makeLandingGate(
  o: Env,
  a: Ns,
  lp: string,
  as: rh.RoundAssets,
  root: () => string,
  out: Env["out"],
  reportReason?: (reason: string | null) => void,
  shared?: () => f.Locks | undefined,
): { gate: NodeGate; grants: Map<string, f.PyJson> } {
  const grants = new Map<string, f.PyJson>();
  const { id, ref } = gateKey(a);
  const ports = nodeGatePorts(lp, as, o.env, o.cwd, out, undefined, shared);
  let checkoutRef: string | undefined;
  // A native review may receive a narrower gate. Update the state used by the recorder.
  const setCheckoutRef = (label: string) => (checkoutRef = label);
  // scriptc may pass a copy of the gate to the policy step. The recorder must
  // still use its approved repository when the checkout policy becomes unreadable.
  let planRepo: string | null = null;
  const pinPlanRepo = (repo: string | null) => void (planRepo = repo);
  const setInputs = (inputs: Ns | undefined) => {
    if (inputs === undefined) delete gate.inputs;
    else gate.inputs = inputs;
  };
  const record = (result: Parameters<typeof recordGate>[2], rec = true) => {
    gate.lastReason = result?.reason ?? null;
    reportReason?.(gate.lastReason);
    if (!rec || a["plan"] === true || (result && a["_revalidate_only"] === true)) return;
    const gateRepo = () => {
      if (planRepo !== null) return planRepo;
      if (typeof gate.repo === "string") return gate.repo;
      const aliases = repoAliases(as.map);
      const cwd = root();
      const key = repoKey(cwd);
      return logRepo(o, cwd, aliases) ?? aliases.get(key) ?? key;
    };
    const repo = result ? gateRepo() : null;
    const data: Gate = {
      gate: id,
      label: typeof ref === "string" ? ref : null,
      checkoutRef,
      repo: () => repo ?? gateRepo(),
      now: () => parseStamp(rh.nowIso(a["now"])),
      inputs: () => (gate.inputs ? f.toPy(gate.inputs as JsonObject) : null),
      retryAfter: null,
      grants,
    };
    try {
      recordGate(ports, data, result);
    } catch (e) {
      if (!(e instanceof rh.Defer) && rh.deferralReason(e) === undefined) throw e;
      ports.print(GATE_RECORD_WARNING);
    }
  };
  const hold: GateLike["hold"] = (reason, action, rec = true, emit = out, detail, followups) => {
    const act = action !== undefined && action !== null && action !== "";
    const told = { ...(act ? { action } : {}), ...(detail === undefined ? {} : { detail }) };
    record({ reason, ...told, ...(followups ? { followups } : {}) }, rec);
    if (act) emit(`action: ${action}`);
    return 3;
  };
  const recordPassed = () => record(null);
  const deferReminder = () => undefined;
  const gate: NodeGate = {
    ...G0,
    deferReminder,
    hold,
    recordPassed,
    setInputs,
    setCheckoutRef,
    pinPlanRepo,
  };
  return { gate, grants };
}

export type ObservedPol = {
  ledgerPath: string;
  repo: string | null;
  ref: string;
  required: boolean;
};

export function confirmObservedStatus(
  envO: Env,
  files: Pick<f.StateFiles, "realpath">,
  a: Ns,
  pre: PreSlice & { gate: NodeGate },
  pol: ObservedPol,
  app: RevApp,
  em: Env["out"],
): number {
  const pf = pre.landingPreflight;
  if (!pf) {
    const missing = stop(HOLD + "rerun land-check");
    return stopHold<NodeGate>(a, pre.gate, missing, "preflight", em);
  }
  const env: Env = Object.assign({}, envO, { out: em, assets: pre.assets });
  const adm = p9a.nodeAdmissionPorts(env, a, pre.decidedAssets);
  const ad = { raw: pre.replay, ledgerRealpath: files.realpath(pol.ledgerPath) };
  const qualifying = app.qualifying ? f.toPy(app.qualifying as unknown as JsonObject) : null;
  const ready = app.ready.map((r) => f.toPy(r as unknown as JsonObject));
  const { repo, ref, required } = pol;
  const r1 = { repoDir: pre.repoDir, repo, ref, current: pf.current, required };
  const result = f.confirmReviewedStatus(adm, a, ad, { ...r1, qualifying, ready });
  return stopHold<NodeGate>(a, pre.gate, result, "receipt-or-forge", em);
}
