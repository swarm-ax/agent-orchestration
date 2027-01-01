// B7a P9b: P6b review-evidence, P7a review-approval, and P8b approved-landing adapters (#617).
import * as rev from "../review/entry.ts";
import {
  defer,
  ownVerifiedNonReviewRow,
  possiblePlan,
  foreignNumber,
  disjointLedgerRow,
  namesSubject,
  githubLabel,
  precheckPolicy,
  chainAdv,
  reviewOnlyForgeRef,
  checkIdentity,
  checkMixedEvidence,
} from "./complex-ref.ts";
import * as p6b from "./entry-p6b.ts";
import * as p7a from "./entry-p7a.ts";
import * as p8b from "./entry-p8b.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import {
  benignOwn,
  localScopeClaim,
  localPlan,
  withoutPython,
  observeClaim,
  shortRefGuard,
  loadCat,
  stopHold,
  foreignRows,
  contributingScope,
  type ScopeContext,
  observationOnly,
  deferredFields,
  decidingEntries,
  settledRounds,
  type Catalog,
  type RC,
} from "./node-review-context.ts";
export * from "./node-review-context.ts";
export { precheckPolicy, reviewOnlyForgeRef } from "./complex-ref.ts";
import { authorRuns, receiptFor, ledgerRefKey, scopeRows } from "./review-authors.ts";
export { validatedOwners } from "./legacy-owners.ts";
export { ledgerNames, legacyCheck } from "./legacy-checkout.ts";
export { governanceSnapshot, ledgerRefKey, watchInputs } from "./governance.ts";
export { planFollowups, planRetro } from "./entry-p8b.ts";
export { checkRanges } from "./entry-p6b.ts";
export { transfersSet } from "../shared/standalone.ts";
export { planRefusal } from "./plan-overlap.ts";
export { protocolReminder, protocolSelectionCheck } from "./protocol-advisories.ts";
type Row = rev.Row;
type Emit = (l: string) => void;
type Ns = Record<string, unknown>;
type JO = ld.JsonObject;
type Str = string | null;
type Cap = readonly [Str, ld.FinalRange | null];
type CS = p8b.ChainState;
type LP = ld.LandingPolicy;
type G = rev.Git;
type Apart = (row: Row) => boolean;
export type RevEv = Extract<p6b.LandingReviewEvidenceResult, { kind: "evidence" }>["evidence"];
export type RevApp = Exclude<p7a.Approved, p7a.Stop>;
const SCOPE = new Set<unknown>(["implementation", "select", "scope"]);
const AUTH_EV = new Set<unknown>("select implementation complete self-review".split(" "));
const LEG_EV = new Set<unknown>([...AUTH_EV, "review-round", "review-cap"]);
const chainOf = (ev: RevEv) => (Object.keys(ev.chain).length > 0 ? ev.chain : null);
function matchRange(rc: RC, ctx: ScopeContext, rows: readonly Row[], allow: boolean) {
  const [bArg, hArg, p] = [ld.optStr(rc.a, "base"), ld.optStr(rc.a, "head"), rc.pol.lp];
  if (bArg === undefined || !rev.isCommitSha(bArg.toLowerCase())) return defer("non-full --base");
  const [base, head] = [rev.reviewCommit(rc.git, bArg), rev.reviewCommit(rc.git, hArg ?? "HEAD")];
  if (base === undefined || head === undefined) return defer("unresolvable range");
  if (allow && rows.length === 0) return { reviews: [], head, lines: [], inheritedFindings: [] };
  const badLeg = (r: Row) => r.ref === p.legacyItem?.ref && (r.base !== base || r.head !== head);
  if (p.legacyItem && rows.some(badLeg))
    throw new ld.LandingError("record a full independent review of the exact landing range");
  contributingScope(rc, ctx, rows, { base, head });
  if (rows.length) return p6b.fullRanges(rc, rows, base, head);
  const fix = p9a.landingReviewFix(rc.a, rc.pre.repoDir, p.repo, p.ref, base, head);
  const al = `ask the owner to decide whether to map that name to ${p.repo} in preferences.ledger.repo_aliases`;
  const t = ` for ledger repository ${p.repo}; if already recorded under another name, ${al}`;
  const m = `record a full review of ${base}..${head}${p.fixedRepo ? t : ""}`;
  throw new p6b.LandingAdviceError(m, [fix]);
}
function checkRow(r: Row, ref: string, sC: boolean, b: string, h?: string): void {
  if (r.event === "review-cap" && sC && r.ref !== ref) defer("review-cap label");
  if (SCOPE.has(r.event)) defer("scope event");
  if (r.event !== "review-round") return;
  if (r.ref !== ref || !rev.truthy(r.base) || r.dirty !== false) defer("alt-unbound-dirty");
  for (const k of deferredFields) if (Object.hasOwn(r, k)) defer("review " + k);
  if (
    (r.base !== b || r.head !== h || rev.truthy(r.delta_from) || r.resolves !== undefined) &&
    (!rev.reviewRowShape(r) || rev.runKey(r.run_id) === undefined)
  )
    defer("cross-range");
}
function skipEntry(r: Row, p: LP): boolean {
  if (r.event === "identity-correction") defer("identity-correction");
  if (rev.isTelemetry(r.event) || r.event === "friction" || r.ref === undefined || r.ref === null)
    return true;
  if (withoutPython() && benignOwn(r, p)) return true;
  if (!ld.parseForgeItem(p.ref) || p.repo === null || ld.aliasRepo(r.repo, p.aliases) !== p.repo)
    return false;
  const leg = r.ref === p.legacyItem?.ref && p.trustedNames.has(p.repo) && LEG_EV.has(r.event);
  return leg || (r.ref === p.ref && (r.event === "implementation" || r.event === "select"));
}
function sameRef(r: Row, p: LP, pNum: Str, n: Str, sC: boolean): boolean {
  const eq = r.ref === p.ref || r.ref === p.legacyItem?.ref || sC || (pNum !== null && n === pNum);
  return eq || ledgerRefKey(r.ref) === ledgerRefKey(p.ref);
}
function checkEntry(r: Row, p: LP, pNum: Str, ap: Apart, bArg: string, hSha?: string): void {
  const [n, sC] = [ld.prNum(r.ref), rev.capRefKey(r.ref) === rev.capRefKey(p.ref)];
  const ok = r.ref === p.ref || n !== null || ld.isPlainRef(r.ref);
  const same = sameRef(r, p, pNum, n, sC);
  const repo = ld.aliasRepo(r.repo, p.aliases);
  if (!same && !ok && ap(r)) return;
  if (repo === null && (same || !ok)) defer("missing repo");
  if (same && repo !== p.repo) defer("repo");
  if (repo === null || !p.names.has(repo)) return;
  if (!ok) defer("complex ref");
  if (same) checkRow(r, p.ref, sC, bArg, hSha);
}

export function entryCheck(
  a: Ns,
  p: LP,
  git: G | undefined,
  cl?: boolean,
  issues: readonly string[] = [],
  later?: (check: () => void) => void,
): (r: Row, tail?: boolean) => void {
  const { ref, signal, approvalAssets } = p;
  const [base, head] = precheckPolicy(a, { ref, signal, approvalAssets }, git);
  const raw = reviewOnlyForgeRef(a, ref);
  const flat = ledgerRefKey(raw);
  const item = raw === undefined ? undefined : ld.parseForgeItem(raw);
  if (item && git !== undefined && f.checkoutForgeRemotes(git, item.repo, ["origin"]).length === 0)
    defer("review-only forge ref differs from origin");
  // Use the forge spelling for identity filters even when the policy ref is a fallback label.
  const sp = raw === undefined ? p : Object.assign({}, p, { ref: raw });
  const lookup = flat === null || flat === ref ? p : Object.assign({}, p, { ref: flat });
  const num = ld.prNum(ld.parseForgeItem(lookup.ref)?.itemId ?? lookup.ref);
  const advice = cl === true && ld.parseForgeItem(lookup.ref) !== undefined;
  const links = issues.length ? issues : a["_linked_issues"];
  const apart: Apart = (row) => disjointLedgerRow(row, sp, links, base);
  const mixed = checkMixedEvidence(lookup);
  const checkShort = shortRefGuard(a, p, base, head);
  const checkAlternate = (r: Row): boolean => {
    mixed(r);
    const alt = r.ref !== p.ref && r.ref !== p.legacyItem?.ref;
    const repo = ld.aliasRepo(r.repo, p.aliases);
    const other = r.ref === p.legacyItem?.ref && repo !== null && !p.names.has(repo);
    if (alt && r.event === "review-round") {
      const cap = githubLabel(r.ref) && rev.capRefKey(r.ref) === rev.capRefKey(p.ref);
      if (sameRef(r, p, num, ld.prNum(r.ref), cap) || namesSubject(r, p.ref)) defer("complex ref");
    }
    return (alt && AUTH_EV.has(r.event)) || (r.event === "review-round" && (alt || other));
  };
  return (r, tail) => {
    // The correction flow is retired without Python, so its rows are passed over.
    if (withoutPython() && r.event === "identity-correction") return;
    if (observationOnly(r)) return;
    // Another repository can flatten to the same ref, so only a verified identity proves the row.
    const own = ownVerifiedNonReviewRow(r, sp);
    const read = !rev.isTelemetry(r.event) && r.event !== "friction";
    if (flat !== null && r.ref === flat && read && !own) defer("flattened review-only forge ref");
    if (foreignNumber(r, sp, tail === true ? undefined : git)) return;
    if (possiblePlan(r, p, base)) defer(localPlan("local plan", r.ref));
    const check = checkIdentity(r, sp, () => {
      if (skipEntry(r, sp) || own) return;
      if (!withoutPython() && localScopeClaim(a, sp, r, base, head)) return;
      const row = raw !== undefined && r.ref === raw ? { ...r, ref: lookup.ref } : r;
      checkEntry(row, lookup, num, apart, base, head);
      checkShort(row);
    });
    if (advice && checkAlternate(r)) later?.(check);
    else check();
  };
}
export function precheckEntries(l: string, a: Ns, p: LP, git?: G, cl?: boolean): void {
  const check = entryCheck(a, p, git, cl);
  const entries = rev.ledgerEntries(l, { strict: false, validate: true });
  for (const [, raw] of entries) check(rev.reviewRow(raw, { allowFloat: true }));
}

export const readLedger = (p: string): readonly rev.Entry[] =>
  rev.ledgerEntries(p, { strict: false });
export const defaultClosing = (o: p9a.NodeLandingEnv, lp: string, cwd: string): f.ClosingPorts => {
  const writer = p9a.nodeLineageWriter(o, lp);
  const metrics = f.rangeMetrics({ cwd, env: o.env });
  const recorder = f.mergedLineage({ writer, metrics, nowMs: Date.now });
  const ev = { events: ["review-round"], strict: false };
  return { reviewRows: () => rev.ledgerEntries(lp, ev).map(([, r]) => rev.reviewRow(r)), recorder };
};

export function nodeReviewEvidence(context: RC, cr: Str, em: Emit): RevEv | number {
  const rc = { ...context, git: p6b.rangeSnapshot(context.git) };
  const [{ lp: p, ledgerPath: lp }, pre, { a, planRef }] = [rc.pol, rc.pre, rc];
  if (chainAdv(pre.assets) || chainAdv(p.approvalAssets)) defer("chain_plan advisory");
  const opts = p.options as unknown as p6b.VerificationOptions;
  let snapshot = rc.entries;
  const entries = (strict = true, validate = p.required) =>
    (snapshot ??= rev.ledgerEntries(lp, { strict, validate }));
  if (p.legacyItem) pre.grants.set("association", ld.fingerprint(p.legacyItem));
  const auth = authorRuns(p, entries, em);
  const planAuthors = rc.planAuthors?.(p);
  const { repoDir, assetsPath: defaultAssets, clearing, prepared, assets, li } = pre;
  const h = { a, repoDir, defaultAssets, itemRef: prepared ? ld.forgeRef(prepared.item) : null };
  const i1 = { ...h, clearing, localTip: li.localTip, capRecovery: cr, prepared };
  const { legacyItem } = p;
  const policy = { ...p, options: opts, assets, planRef };
  const i2 = { ...i1, full: a["full"] === true, policy };
  const res = p6b.landingReviewEvidence({
    ...i2,
    ports: {
      readEntries: (strict, validate) => {
        const rows = entries(strict, validate);
        for (const [, raw] of rows)
          if (raw.get("event") === "review-round") observeClaim(em, p, raw, "review-round");
        return rows;
      },
      authorRuns: (s, c) => planAuthors?.runs ?? auth(p.ref, s, c),
      ...(legacyItem ? { authorRunsForRef: auth } : {}),
      disqualifiedRuns: (rows, cat) => rev.disqualifiedRuns(rows, cat as () => Catalog),
      classifyResolutions: (rows, au) => p6b.classifyRows(rc.git, rows, { ...opts }, au),
      loadCatalog: () => loadCat(pre),
      authorReceipts: () => {
        const receipt = planAuthors?.authorFor ?? receiptFor(p, entries(), em);
        return (base, head) => {
          try {
            return receipt(base, head);
          } catch (err) {
            if (err instanceof f.PyValueError) throw new ld.LandingError(err.message);
            throw err;
          }
        };
      },
      checkedRangeDiffs: () => defer("range-diff"),
      evidenceProjection: () => p6b.CAP_PROJECTION,
      landingReview: (rows, allow, _errs, _chain, ctx) => {
        if (prepared && (rows.length > 0 || allow)) {
          const check = entryCheck(a, p, rc.git, false, prepared.state.linked_issues);
          const foreign = foreignRows(a, p, prepared.state.linked_issues ?? []);
          for (const [, raw] of decidingEntries(rc, entries()))
            if (foreign(raw)) rev.checkReviewRow(raw);
            else if (planRef === undefined || raw.get("ref") !== planRef)
              check(rev.reviewRow(raw, { allowFloat: true }));
        }
        const match = (found: readonly Row[]) => matchRange(rc, ctx, found, allow);
        return rc.planAuthors ? settledRounds(rows, a, p.options, match) : match(rows);
      },
      verify: { qualifies: () => false, coversGap: () => false, checkoutRef: () => p.ref },
      findings: {
        rebasedResolutionAction: (cur, rows) => p6b.rebased(rc, cur, rows),
        recoveryCommands: (q) =>
          p6b
            .recoveryCommands(rc, { ...q })
            .map(({ text }): { text: string; steps?: string[] } => ({ text })),
        ...(rc.pre.gate.planAdvice ? { reviewAdvisory: rc.pre.gate.planAdvice } : {}),
      },
    },
  });
  pre.gate.inputs = pre.gateInputs = res.gateInputs;
  pre.gate.setInputs?.(res.gateInputs);
  for (const l of res.lines) em(l);
  return res.kind !== "hold" ? res.evidence : stopHold(a, pre.gate, res.stop, "review", em);
}

export function nodeReviewApproval(rc: RC, ev: RevEv, cr: Str, em: Emit): RevApp | number {
  const [{ lp: p, parsed }, pre, { a }] = [rc.pol, rc.pre, rc];
  const { replay, repoDir, clearing, prepared, gateInputs, assets } = pre;
  const [cat, re] = [(ev.catalog as Catalog | null) ?? null, new Set(ev.rebaseErrors.keys())];
  const evidence = { ...ev, catalog: cat, rebaseErrors: re, chain: chainOf(ev) };
  const policy = { ...p, parsed, assets };
  const i1 = { a, replay, repoDir, clearing, item: prepared?.item ?? null, gateInputs };
  const entries = rc.entries ?? readLedger(rc.pol.ledgerPath);
  const planAuthors = rc.planAuthors?.(p);
  const io1 = {
    loadCatalog: () => loadCat(pre),
    implementationReceipt: planAuthors?.authorFor ?? receiptFor(p, entries, em),
  };
  const io2: p7a.ApprovalPorts = {
    ...io1,
    scopeRows: () => planAuthors?.selections ?? scopeRows(p, entries),
    ledgerAttempt: () => defer("live"),
    emit: em,
  };
  const out = p7a.landingReviewApproval(
    { ...i1, policy: { ...policy }, evidence, capRecovery: cr },
    io2,
  );
  if (!("rc" in out)) return out;
  if (out.recovery !== undefined) a["_landing_recovery"] = out.recovery;
  // Python prints this one hold's action itself, so a plan's gate never keeps it.
  if (a["plan"] === true && out.reason === "review-required") {
    rc.o.out(`action: ${out.action}`);
    return pre.gate.hold(out.reason, undefined, true, em);
  }
  return pre.gate.hold(out.reason, out.action, true, em);
}

function invalidChain(chain: ReturnType<typeof chainOf>): boolean {
  if (chain === null) return false;
  const merges = chain["merges"];
  return (
    Object.hasOwn(chain, "__proto__") ||
    (merges !== undefined && !(Array.isArray(merges) && merges.every((x) => typeof x === "string")))
  );
}

const followupCtx = (rc: RC) => ({
  a: rc.pre.replay,
  policy: { repo: rc.pol.lp.repo, aliases: rc.pol.lp.aliases },
  assets: rc.pre.assets,
  item: rc.pre.prepared?.item ?? null,
  linked: ld.oneCall(rc.a) ? (rc.pre.prepared?.state.linked_issues ?? []) : [],
  now: rc.pol.lp.now,
});

export function nodeApprovedLanding(rc: RC, ev: RevEv, app: RevApp, cap: Cap, em: Emit): number {
  const [{ o, a, pre }, { lp: p, ledgerPath: lp, parsed }] = [rc, rc.pol];
  const [files, clock] = [f.nodeStateFiles(o.cwd), () => p9a.nodeClock({ ...o }).monotonic()];
  const { replay, repoDir, clearing, prepared, assets, li, gate } = pre;
  const [chain, fu] = [chainOf(ev), pre.followups?.plan];
  const tr = rc.chainTracker ?? p9a.createRevalidatedChainState(a);
  if (clearing) defer("--clear-followup");
  if (invalidChain(chain))
    return gate.hold("review", ld.HOLD + "verify the review chain and retry", false, em);
  const pf = pre.landingPreflight;
  if (prepared && !pf) return gate.hold("preflight", ld.HOLD + "rerun land-check", false, em);
  if (a["_revalidate_only"] !== true) delete a["_revalidated_chain_state"];
  const readRev = (v = a["_revalidated_chain_state"]): CS | null =>
    tr.revalidatedChainState() ?? (Array.isArray(v) ? (v as unknown as CS) : null);
  const m0 = { exec: rc.exec, runCheck: f.nodeRunCheck, tree: f.nodeTempTree, clock, out: em };
  const mr = f.mergedResult({ ...m0, env: o.env, cwd: o.cwd, probe: o.probe ?? f.probeGh });
  const harness = ld.effectiveHarness(o.env, a["current_harness"]);
  const p0 = { ...p, parsed, assets, harness };
  const policy = { ...p0, ledgerPath: lp, targetPolicy: parsed };
  const { rows, ready, available, disclosureRows } = ev;
  const e1 = { rows, ready, chain, available, disclosureRows };
  const evidence = { ...e1, catalog: ev.catalog ?? null, head: ev.head };
  const preflight = {
    clearing,
    prepared: prepared ? { item: prepared.item, state: prepared.state } : null,
    policySource: null,
  };
  const { qualifying, ready: approved, attested, catalog } = app;
  const approval: p8b.ApprovedLandingInput["approval"] = {
    qualifying,
    ready: approved,
    attested,
    catalog,
  };
  const i1 = { a, preflight, policy, evidence, approval };
  const i2 = { waivedVerification: pre.gateInputs.waived_verification, capRecovery: cap[0] };
  const inp = { ...i1, ...i2, evidenceRevision: a["_landing_evidence_revision"], capFinal: cap[1] };
  const remind = p8b.retroReminder(pre.followups?.retro);
  const df = (r: ld.Reminder) => gate.deferReminder(() => r.produce(), r.prefix);
  const mcO = { a, recheckPorts: rc.recheck, ledgerPath: lp };
  const res = p8b.approvedLanding(inp, {
    emit: em,
    defer: df,
    realpath: (x) => files.realpath(f.expandUser(x, o.env)),
    setGrant: (k, d) => void pre.grants.set(k, d),
    onPassed: () => remind(em),
    setLandingDecision: (d) => void (gate.landingDecision = d),
    setEvidenceRevision: (r) =>
      void (a["_landing_evidence_revision"] = rc.entries ? rc.recheck.revision() : r),
    onRevalidatedChainState: tr.onRevalidatedChainState,
    revalidatedChainState: readRev,
    mergeChain: p9a.nodeMergeChainPorts(o, rc.appendMC, mcO),
    ...p8b.followupPorts(fu, gate, pre.gateInputs, em, replay, followupCtx(rc)),
    checkTarget: (head, capRecovery, capFinal) => {
      if (li.targetTip === null) return undefined;
      const t1 = { a, replay, repoDir, tip: li.targetTip, localRemote: li.localRemote, head };
      const t2 = { ...t1, queue: p.queue, targetPolicy: parsed, ref: p.ref, assets, git: rc.git };
      const t3 = { ...t2, capRecovery, capFinal, clock, mergedResult: mr, defer: df };
      return ld.checkLandingTarget({ ...t3 });
    },
    finishLanding: (c) => {
      if (!pf) return ld.hold("preflight", ld.HOLD + "rerun land-check", false);
      const admission = { raw: replay, ledgerRealpath: files.realpath(lp) };
      const fp = p9a.nodeFinishPorts(
        Object.assign({}, o, { out: em }),
        c.a,
        pre.decidedAssets,
        rc.recheck,
        pre.closing ?? defaultClosing(o, lp, repoDir),
        remind,
      );
      const f1 = { repo: c.repo, inputs: c.inputs as JO, evidence: c.evidence as JO };
      const f2 = { ...f1, action: c.action, attestation: c.adapterAttestation, admission };
      return f.finishLanding(rc.publish ? { ...fp, publish: rc.publish } : fp, c.a, pf, f2);
    },
  });
  const s = res.stop;
  if (res.manualLand !== undefined) a["_manual_land"] = res.manualLand;
  if (s.passed) remind(em);
  return s.rc === 0 && !s.passed ? 0 : stopHold(a, gate, s, "landing", em);
}
