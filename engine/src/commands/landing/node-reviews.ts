// B7a P9b: P6b review-evidence, P7a review-approval, and P8b approved-landing adapters (#617).
import { loadCatalog, type Catalog } from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import { defer } from "../review/node-round-helpers.ts";
import * as p6b from "./entry-p6b.ts";
import * as p7a from "./entry-p7a.ts";
import * as p8b from "./entry-p8b.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";

type Row = rev.Row;
type Emit = (l: string) => void;
type Ns = Record<string, unknown>;
type JO = ld.JsonObject;
type Str = string | null;
type Cap = readonly [Str, ld.FinalRange | null];
type CS = p8b.ChainState;
type Assets = p7a.ApprovalPolicy["assets"];
export type RevEv = Extract<p6b.LandingReviewEvidenceResult, { kind: "evidence" }>["evidence"];
export type RevApp = Exclude<p7a.Approved, p7a.Stop>;
const UN = ["scope", "old_base", "old_head", "delta_from", "candidate_sha256"];
const UN2 = [...UN, "candidate_manifest_sha256", "unexecuted", "resolves"];
const SCOPE = new Set(["implementation", "select", "scope"]);
const CAT = "../../../../skills/agent-orchestration/catalog.yaml";
const FU0 = { exposed: [], holdHours: 24, allFollowups: [], followups: [], hold: null };
const nowOf = (d: Date) => ({ ms: d.getTime(), offsetMinutes: -d.getTimezoneOffset() });
const chainOf = (ev: RevEv) => (Object.keys(ev.chain).length > 0 ? ev.chain : null);
const loadCat = (p: PreSlice) =>
  loadCatalog(p.catalogPath || new URL(CAT, import.meta.url).pathname, p.assetsPath);
const hasFu = (as: Assets, fu = as.get("followups")) =>
  fu !== undefined && fu !== null && (!Array.isArray(fu) || fu.length > 0);
const chainAdv = (
  as: Assets,
  p = as.get("preferences"),
  r = p instanceof Map ? p.get("review") : 0,
) => r instanceof Map && r.get("chain_plan") === "advisory";
export function stopHold(a: Ns, g: GateLike, s: ld.LandingStop, fb: string, em?: Emit): number {
  if (s.recovery !== undefined) a["_landing_recovery"] = s.recovery;
  return g.hold(s.lastReason ?? fb, s.action, s.recorded !== null, em);
}

export type GateLike = {
  landingDecision: unknown;
  deferReminder: (fn: () => string | readonly string[] | null, prefix?: string) => void;
  hold: (r: string, act?: Str, rec?: boolean, em?: Emit) => number;
  recordPassed: () => void;
};
export type PreSlice = Record<"repoDir" | "assetsPath" | "catalogPath" | "ledgerPath", string> & {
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
};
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
  chainTracker?: p9a.RevalidatedChainTracker;
};

function matchRange(rc: RC, rows: readonly Row[], allow: boolean) {
  const [bArg, hArg, p] = [ld.optStr(rc.a, "base"), ld.optStr(rc.a, "head"), rc.pol.lp];
  const empty = { inheritedFindings: [] as Row[], lines: [] as string[] };
  if (bArg === undefined || !rev.isCommitSha(bArg.toLowerCase())) return defer("non-full --base");
  const [base, head] = [rev.reviewCommit(rc.git, bArg), rev.reviewCommit(rc.git, hArg ?? "HEAD")];
  if (base === undefined || head === undefined) return defer("unresolvable range");
  if (allow && rows.length === 0) return { reviews: [] as const, head, ...empty };
  const num = rows.map((r, i) => [i + 1, r] as const);
  const exact = num.filter(([, r]) => r.base === base && r.head === head);
  if (exact.length === 0) {
    if (rows.some((r) => r.base === base && r.head !== head)) defer("prior reviewed head");
    const fix = p9a.landingReviewFix(rc.a, rc.pre.repoDir, p.repo, p.ref, base, head);
    const al = `ask the owner to decide whether to map that name to ${p.repo} in preferences.ledger.repo_aliases`;
    const t = ` for ledger repository ${p.repo}; if already recorded under another name, ${al}`;
    const msg = `record a full review of ${base}..${head}${p.fixedRepo ? t : ""}`;
    throw new p6b.LandingAdviceError(msg, [fix]);
  }
  return { reviews: exact, head, ...empty };
}

function precheckPolicy(a: Ns, pol: ld.LandingPolicy, git?: rev.Git): [string, string | undefined] {
  if (ld.optStr(a, "clear_followup") !== undefined) defer("--clear-followup");
  if ((a["risk"] === "high" || pol.required) && hasFu(pol.approvalAssets)) defer("followups");
  if (pol.signal !== "none") defer("live attestation");
  if (chainAdv(pol.approvalAssets)) defer("chain_plan advisory");
  const [bArg, hArg] = [ld.optStr(a, "base")?.toLowerCase(), ld.optStr(a, "head")?.toLowerCase()];
  if (bArg === undefined || !rev.isCommitSha(bArg)) return defer("non-full --base");
  if (git !== undefined && rev.reviewCommit(git, bArg) === undefined) defer("unresolvable --base");
  const hSha = hArg ?? (git !== undefined ? rev.reviewCommit(git, "HEAD") : undefined);
  return [bArg, hSha];
}

function checkRow(r: Row, sameRef: boolean, sameCap: boolean, bArg: string, hSha?: string): void {
  if (r.event === "review-cap" && sameCap) defer("cap");
  if (typeof r.event === "string" && SCOPE.has(r.event) && (sameRef || sameCap)) defer(r.event);
  if (r.event !== "review-round" || !sameRef) return;
  if (UN2.some((k) => Object.hasOwn(r, k)) || rev.truthy(r.adjudication_ids)) defer("row");
  if (!rev.truthy(r.base) || r.dirty !== false) defer("unbound-or-dirty");
  if (r.base !== bArg || hSha === undefined || r.head !== hSha) defer("cross-range");
}

export function precheckEntries(path: string, a: Ns, pol: ld.LandingPolicy, git?: rev.Git): void {
  const [bArg, hSha] = precheckPolicy(a, pol, git);
  let entries: readonly rev.Entry[];
  try {
    entries = rev.ledgerEntries(path, { strict: false, validate: true });
  } catch (e) {
    if (e instanceof rev.MalformedRowError) return defer("malformed ledger row");
    throw e;
  }
  for (const [, raw] of entries) {
    const r = rev.reviewRow(raw);
    if (r.ref === undefined || r.ref === null) continue;
    const sameRef = ledgerRefKey(r.ref) === ledgerRefKey(pol.ref) || r.ref === pol.ref;
    const sameCap = rev.capRefKey(r.ref) === rev.capRefKey(pol.ref);
    if (!sameRef && !sameCap) continue;
    const repo = ld.aliasRepo(r.repo, pol.aliases);
    if (repo === null) return defer("missing repo");
    if (pol.fixedRepo && pol.repo !== null && repo !== pol.repo) defer("foreign repo");
    if (pol.names.has(repo)) checkRow(r, sameRef, sameCap, bArg, hSha);
  }
}

export const readLedger = (p: string): readonly rev.Entry[] =>
  rev.ledgerEntries(p, { strict: false });
export const defaultClosing = (o: p9a.NodeLandingEnv, lp: string, cwd: string): f.ClosingPorts => {
  const writer = () => ({ ok: false as const, reason: "no-state-store" as const, detail: "" });
  const metrics = f.rangeMetrics({ cwd, env: o.env });
  const recorder = f.mergedLineage({ writer, metrics, nowMs: () => Date.now() });
  const ev = { events: ["review-round"], strict: false };
  return { reviewRows: () => rev.ledgerEntries(lp, ev).map(([, r]) => rev.reviewRow(r)), recorder };
};

function recCmds(rc: RC, q: { rows: readonly Row[]; fix: boolean }) {
  const isOk = (r: Row) => rev.truthy(r.base) && typeof r.run_id === "string" && r.run_id !== "";
  const rs = q.rows.filter(isOk);
  const r0 = rs[0];
  if (r0 === undefined) return [];
  const ids = [...new Set(rs.map((r) => String(r.run_id)))].sort();
  const [a, p] = [{ ...rc.a, cmd: "review-round" }, rc.pol.lp];
  const [base, head, delta] = q.fix ? [r0.base, null, r0.head] : [r0.base, r0.head, null];
  const sp = { repoDir: rc.pre.repoDir, repo: p.repo ?? "", ref: p.ref, base, head, delta };
  return [{ text: rev.reviewFixCommand(a, { ...sp, rebase: null, resolves: ids }) }];
}

export function nodeReviewEvidence(rc: RC, cr: Str, em: Emit): RevEv | number {
  const [{ lp: p, ledgerPath: lp }, pre, { a }] = [rc.pol, rc.pre, rc];
  if (chainAdv(pre.assets) || chainAdv(p.approvalAssets)) defer("chain_plan advisory");
  const opts = p.options as unknown as rev.ReviewOptions;
  const auth = (ref: string, strict: boolean, cap: boolean) => {
    const ko = cap ? { key: (x: unknown) => rev.capRefKey(x) ?? null } : {};
    const ao = { strict, roles: ["implementer", "orchestrator"], ...ko };
    return rev.reviewAuthorRuns(lp, ref, p.names, p.aliases, ao);
  };
  const { repoDir, assetsPath: defaultAssets, clearing, prepared, assets, li } = pre;
  const policy = { ...p, assets, approvalAssets: p.approvalAssets, options: opts };
  const h = { a, repoDir, defaultAssets, itemRef: prepared ? ld.forgeRef(prepared.item) : null };
  const i1 = { ...h, clearing, localTip: li.localTip, capRecovery: cr, prepared };
  const rec = (q: { rows: readonly Row[]; fix: boolean }) => recCmds(rc, q);
  const res = p6b.landingReviewEvidence({
    ...i1,
    full: a["full"] === true,
    policy,
    ports: {
      readEntries: (strict, validate) => rev.ledgerEntries(lp, { strict, validate }),
      authorRuns: (s, c) => auth(p.ref, s, c),
      authorRunsForRef: auth,
      disqualifiedRuns: (rows, cat) => rev.disqualifiedRuns(rows, cat as () => Catalog),
      classifyResolutions: (rows, au) => {
        const cts = rev.numberedRounds(rows, opts);
        const isA = (r: Row) => typeof r.run_id === "string" && au.has(rev.runKey(r.run_id) ?? "");
        return rows.map((r, i) => ({ ...r, _cap_round: cts[i] ?? 0, _implementer_run: isA(r) }));
      },
      loadCatalog: () => loadCat(pre),
      authorReceipts: () => () => ({}),
      checkedRangeDiffs: () => defer("range-diff"),
      landingReview: (rows, allow) => matchRange(rc, rows, allow),
      verify: { qualifies: () => false, coversGap: () => false, checkoutRef: () => p.ref },
      findings: { rebasedResolutionAction: () => defer("rebased"), recoveryCommands: rec },
    },
  });
  pre.gateInputs = res.gateInputs;
  for (const l of res.lines) em(l);
  if (res.kind !== "hold") return res.evidence;
  return stopHold(a, pre.gate, res.stop, "review-evidence", em);
}

export function nodeReviewApproval(rc: RC, ev: RevEv, cr: Str, em: Emit): RevApp | number {
  const [{ lp: p, parsed }, pre, { a }] = [rc.pol, rc.pre, rc];
  const { replay, repoDir, clearing, prepared, gateInputs, assets } = pre;
  const cat = (ev.catalog as Catalog | null) ?? null;
  const rebaseErrors = new Set(ev.rebaseErrors.keys());
  const evidence = { ...ev, catalog: cat, rebaseErrors, chain: chainOf(ev) };
  const policy = { ...p, parsed, assets, now: nowOf(p.now) };
  const i1 = { a, replay, repoDir, clearing, item: prepared?.item ?? null, gateInputs };
  const io1 = { loadCatalog: () => loadCat(pre), implementationReceipt: () => ({}) };
  const io2 = { ...io1, scopeRows: () => [], ledgerAttempt: () => defer("live attestation") };
  const [arg, io] = [
    { ...i1, policy, evidence, capRecovery: cr },
    { ...io2, emit: em },
  ];
  const out = p7a.landingReviewApproval(arg, io);
  if (!("rc" in out)) return out;
  if (out.recovery !== undefined) a["_landing_recovery"] = out.recovery;
  return pre.gate.hold(out.reason, out.action, true, em);
}

export function nodeApprovedLanding(rc: RC, ev: RevEv, app: RevApp, cap: Cap, em: Emit): number {
  const { o, a, pre, pol } = rc;
  const [{ lp: p, ledgerPath: lp, parsed }, files] = [pol, f.nodeStateFiles(o.cwd)];
  const { replay, repoDir, clearing, prepared, assets, li, gate } = pre;
  if (clearing) defer("--clear-followup");
  const chain = chainOf(ev);
  if (chain !== null) {
    const m = chain["merges"];
    const okM = Array.isArray(m) && m.every((x) => typeof x === "string");
    if (Object.hasOwn(chain, "__proto__")) defer("chain __proto__");
    if (m !== undefined && !okM) defer("chain merges");
  }
  if (a["_revalidate_only"] !== true) delete a["_revalidated_chain_state"];
  const tr = rc.chainTracker ?? p9a.createRevalidatedChainState(a);
  const readRev = (): CS | null => {
    const v = a["_revalidated_chain_state"];
    return tr.revalidatedChainState() ?? (Array.isArray(v) ? (v as unknown as CS) : null);
  };
  const clock = () => p9a.nodeClock(o).monotonic();
  const m0 = { exec: rc.exec, runCheck: f.nodeRunCheck, tree: f.nodeTempTree, clock, out: em };
  const mr = f.mergedResult({ ...m0, env: o.env, cwd: o.cwd, probe: o.probe ?? f.probeGh });
  const p0 = { ...p, parsed, assets, harness: ld.optStr(a, "current_harness") ?? null };
  const policy = { ...p0, ledgerPath: lp, now: nowOf(p.now), targetPolicy: parsed };
  const evidence = { ...ev, catalog: (ev.catalog as p8b.Cat) ?? null, chain };
  const preflight = { clearing, prepared, policySource: null };
  const i1 = { a, preflight, policy, evidence, approval: app };
  const i2 = { waivedVerification: pre.gateInputs.waived_verification, capRecovery: cap[0] };
  const inp = { ...i1, ...i2, evidenceRevision: a["_landing_evidence_revision"], capFinal: cap[1] };
  const deferR = (r: ld.Reminder) => gate.deferReminder(() => r.produce(), r.prefix);
  const mcO = { a, recheckPorts: rc.recheck, ledgerPath: lp };
  const badFu = hasFu(assets) || hasFu(p.approvalAssets);
  const res = p8b.approvedLanding(inp, {
    emit: em,
    defer: deferR,
    realpath: (x) => files.realpath(f.expandUser(x, o.env)),
    setGrant: (k, d) => void pre.grants.set(k, d),
    onPassed: () => gate.recordPassed(),
    setLandingDecision: (d) => void (gate.landingDecision = d),
    setEvidenceRevision: (r) => void (a["_landing_evidence_revision"] = r),
    onRevalidatedChainState: tr.onRevalidatedChainState,
    revalidatedChainState: readRev,
    mergeChain: p9a.nodeMergeChainPorts(o, rc.appendMC, mcO),
    followupInputs: (catalog) => (badFu ? defer("landing followups") : { catalog, ...FU0 }),
    checkTarget: (head, capRecovery, capFinal) => {
      if (li.targetTip === null) return undefined;
      const t1 = { a, replay, repoDir, tip: li.targetTip, localRemote: li.localRemote, head };
      const t2 = { ...t1, queue: p.queue, targetPolicy: parsed, ref: p.ref, assets, git: rc.git };
      const t3 = { ...t2, capRecovery, capFinal, clock, mergedResult: mr, defer: deferR };
      return ld.checkLandingTarget(t3);
    },
    finishLanding: (c) => {
      const pf = pre.landingPreflight ?? defer("missing landingPreflight");
      const admission = { raw: replay, ledgerRealpath: files.realpath(lp) };
      const fp = p9a.nodeFinishPorts({ ...o, out: em }, c.a, pre.decidedAssets, rc.recheck);
      const f1 = { repo: c.repo, inputs: c.inputs as JO, evidence: c.evidence as JO };
      const f2 = { ...f1, action: c.action, attestation: c.adapterAttestation, admission };
      return f.finishLanding(fp, c.a, pf, f2);
    },
  });
  const s = res.stop;
  if (res.manualLand !== undefined) a["_manual_land"] = res.manualLand;
  if (s.passed === true) {
    if (s.recovery !== undefined) a["_landing_recovery"] = s.recovery;
    if (s.action !== null) em(`action: ${s.action}`);
    return s.rc;
  }
  return s.rc === 0 ? 0 : stopHold(a, gate, s, "landing", em);
}
