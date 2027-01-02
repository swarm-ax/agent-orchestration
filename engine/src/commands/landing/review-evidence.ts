import { preference } from "../../core/assets.ts";
import { LedgerAccessError, MalformedRowError, type Entry } from "../review/ledger-read.ts";
import { truthy, type Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import * as ld from "./entry.ts";
import { PyOSError } from "./forge/errors.ts";
import * as rf from "./review-findings.ts";
import * as lg from "./review-linked-gate.ts";
import * as rg from "./review-rows-gate.ts";
import * as vg from "./review-verification-gate.ts";

type Str = string | null;
type Obj = Record<string, unknown>;
type StrSet = ReadonlySet<string>;
type ErrMap = ReadonlyMap<number, string>;
type Rows = readonly Row[];
type Rev = readonly [number, Row];
type Strs = readonly string[];
type AuthorFn = (b: string, h: string) => Row | null;
type Findings = readonly NonNullable<rf.FindingsHold["ignoredLinked"]>[number][];
type Ctx = { catalog: () => unknown; authorFor: AuthorFn; impl: StrSet };
type Run = { chain: Obj; gi: Obj; lines: string[]; limitRun: Str; strict: boolean; hasPr: boolean };
type Lr = { reviews: readonly Rev[]; head: string; inheritedFindings: Rows; lines: Strs };
type ResBase = { gateInputs: Obj; lines: string[] };
type HoldRes = ResBase & { kind: "hold"; stop: ld.LandingStop; ignoredLinked?: Findings };
type Input = LandingReviewEvidenceInput;
const hasRange = (r: Row) => ["scope", "old_base", "old_head"].some((k) => Object.hasOwn(r, k));
const sameSets = (l: StrSet, r: StrSet) => l.size === r.size && [...l].every((x) => r.has(x));
const mkHold = (stop: ld.LandingStop, lines: string[], gateInputs: Obj, ig?: Findings): HoldRes =>
  ig === undefined
    ? { kind: "hold", stop, lines, gateInputs }
    : { kind: "hold", stop, lines, gateInputs, ignoredLinked: ig };

export { LandingError } from "./entry.ts";
export class LandingAdviceError extends ld.LandingError {
  readonly steps: readonly string[];
  readonly lines: readonly string[];
  readonly replan: boolean;
  constructor(message: string, steps: Strs = [], lines: Strs = [], replan = false) {
    super(message);
    this.steps = steps;
    this.lines = lines;
    this.replan = replan;
  }
}
type ProjKeys = "unresolvedItems" | "sameItems" | "hasCapDecision";
export type EvidenceProjection = { requestTarget: unknown } & Record<ProjKeys, boolean>;
/** What a landing without a cap decision reads: a generated checkout name holds without a gate record. */
export const CAP_PROJECTION: EvidenceProjection = {
  requestTarget: null,
  unresolvedItems: false,
  sameItems: false,
  hasCapDecision: false,
};
type FKeys = "rebasedResolutionAction" | "recoveryCommands" | "reviewAdvisory";
export type LandingReviewEvidencePorts = {
  readEntries: (strict: boolean, validate: boolean) => readonly Entry[];
  authorRuns: (strict: boolean, capSource: boolean) => StrSet;
  authorRunsForRef?: ((ref: string, strict: boolean, capSource: boolean) => StrSet) | undefined;
  disqualifiedRuns: (rows: Rows, catalog: () => unknown) => readonly string[];
  classifyResolutions: (rows: Rows, authors: StrSet) => Rows;
  loadCatalog: () => unknown;
  authorReceipts: () => AuthorFn;
  checkedRangeDiffs: (rows: Rows, ctx: Ctx) => ErrMap;
  landingReview: (rows: Rows, allow: boolean, errs: ErrMap, chain: Obj, ctx: Ctx) => Lr;
  verify: vg.VerificationPorts;
  findings: Pick<rf.HoldFindingsInput, FKeys>;
  evidenceProjection?: (() => EvidenceProjection | null) | undefined;
};
type Pol = Pick<rg.LandingRowsInput, "ref" | "names" | "trustedNames" | "aliases"> &
  Pick<vg.CheckVerificationInput, "options"> &
  Pick<rg.LandingRowsInput, "planRef"> &
  Record<"assets" | "approvalAssets", vg.CheckVerificationInput["approvalAssets"]> & {
    repo: Str;
    required: boolean;
    signal: string;
    attestation: unknown;
    legacyItem: { repo: string; ref: string } | null;
  };
type LKeys = "pr" | "issues" | "foreign" | "independence" | "fixCommand";
type LinkedCfg = Partial<Pick<rf.LinkedGateInput, LKeys>> & { issueRefs?: Strs };
type InKeys = "a" | "repoDir" | "defaultAssets" | "itemRef" | "clearing";
type InBase = Pick<vg.CheckVerificationInput, InKeys> & Record<"localTip" | "capRecovery", Str>;
export type LandingReviewEvidenceInput = InBase & {
  prepared: (ld.Prepared & { saved?: ld.JsonObject | null }) | null;
  full: boolean;
  policy: Pol;
  ports: LandingReviewEvidencePorts;
  linked?: LinkedCfg | undefined;
};
type EvA = Record<"disclosureRows" | "rows" | "ready", Row[]> & {
  available: string[] | null;
  catalog: unknown;
};
type Ev = EvA & { rebaseErrors: ErrMap; head: string; chain: Obj };
type EvOk = ResBase & { kind: "evidence"; evidence: Ev; ignoredLinked: Findings };
export type LandingReviewEvidenceResult = EvOk | HoldRes;

function isUnrecorded(i: Input, hasCap: boolean): boolean {
  const p = i.ports.evidenceProjection?.() ?? null;
  if (p === null || i.a.plan === true) return false;
  if (truthy(p.requestTarget) && p.unresolvedItems && !p.sameItems) return true;
  return hasCap && lg.suspiciousRepo(ld.repoKey(i.repoDir)) && !p.hasCapDecision;
}

function handleError(err: unknown, i: Input, gi: Obj, lines: string[]): HoldRes {
  if (err instanceof Defer) throw err;
  if (err instanceof LedgerAccessError || err instanceof PyOSError) {
    const s = ld.hold("review-ledger", `${ld.HOLD}restore access to the review ledger`);
    return mkHold(s, lines, gi);
  }
  if (!(err instanceof ld.LandingError) && !(err instanceof MalformedRowError)) throw err;
  if (err instanceof LandingAdviceError) lines.push(...err.lines);
  const [cap, steps] = [i.capRecovery, err instanceof LandingAdviceError ? err.steps : []];
  const hasCap = cap !== null && cap !== "";
  const adv = i.a.plan === true || preference(i.policy.assets, "review.chain_plan") === "advisory";
  const replan = err instanceof LandingAdviceError && err.replan;
  if (!hasCap && adv) i.ports.findings.reviewAdvisory?.(err.message, steps, replan);
  const rec = !hasCap && steps.length > 0 ? steps.join(" && ") : undefined;
  const msg = ld.HOLD + (hasCap ? cap : err.message);
  const stop = ld.hold("review-evidence", msg, !isUnrecorded(i, hasCap));
  return mkHold(rec !== undefined ? Object.assign({}, stop, { recovery: rec }) : stop, lines, gi);
}

function runPass(passRows: Row[], i: Input, ctx: Ctx, run: Run) {
  const { a, policy: p, ports } = i;
  const authors = new Set([...ctx.impl, ...ports.disqualifiedRuns(passRows, ctx.catalog)]);
  const classified = ports.classifyResolutions(passRows, authors);
  const errs: ErrMap = passRows.some(hasRange)
    ? ports.checkedRangeDiffs(classified, ctx)
    : new Map<number, string>();
  const allow = (p.required || i.localTip !== null) && p.signal === "none";
  const lr = ports.landingReview(classified, allow, errs, run.chain, ctx);
  run.lines.push(...lr.lines);
  const { accepted, blocked } = rg.reviewDecisions(lr.reviews, { ...p.options });
  let { rows, ready } = rg.budgetReady(passRows, accepted, run.limitRun, i.capRecovery);
  const { repoDir, defaultAssets, itemRef, clearing, capRecovery, full } = i;
  const { ref, aliases, options, approvalAssets } = p;
  if (classified.some((r) => Object.hasOwn(r, "unexecuted"))) {
    const leg = p.legacyItem?.ref ?? null;
    const { qualifies, coversGap, checkoutRef, fixCommand, scopeCommand, shadowMatch } =
      ports.verify;
    const vA = {
      qualifies,
      coversGap,
      checkoutRef,
      fixCommand,
      scopeCommand,
      shadowMatch,
      a,
      repoDir,
      repo: p.repo ?? "",
      ref,
      defaultAssets,
      itemRef,
      clearing,
      aliases,
      options,
      approvalAssets,
      legacyItemRef: leg,
      rows: classified,
      accepted,
    };
    const vB = { head: lr.head, rebaseErrors: errs, authorFor: ctx.authorFor };
    const v = vg.checkLandingVerification({ ...vA, ...vB });
    if (v.kind === "hold") return mkHold(v.stop, [...run.lines, ...v.lines], run.gi);
    if (v.kind === "waived") {
      run.gi.waived_verification = v.waivedVerification;
      run.lines.push(...v.lines);
    }
    ready = ready.filter((r) => !Object.hasOwn(r, "unexecuted"));
  }
  if (lr.inheritedFindings.length > 0 || blocked.length > 0) {
    const verified = classified.filter((_, idx) => !errs.has(idx + 1));
    const current: readonly [Str, string] = [ld.optStr(a, "base") ?? null, lr.head];
    const chainPlan = preference(p.assets, "review.chain_plan");
    const { rebasedResolutionAction, recoveryCommands, reviewAdvisory } = ports.findings;
    const fBase = {
      a,
      capRecovery,
      full,
      rebasedResolutionAction,
      recoveryCommands,
      ...(reviewAdvisory ? { reviewAdvisory } : {}),
      current,
      verified,
      chainPlan,
      blocked,
    };
    const h = rf.holdReviewFindings({
      ...fBase,
      options: { ...p.options },
      inherited: lr.inheritedFindings,
    });
    return mkHold(h.stop, [...run.lines, ...h.lines], run.gi);
  }
  return { rows, classified, reviews: lr.reviews, ready, head: lr.head, errs, authors };
}

type PassOut = Exclude<ReturnType<typeof runPass>, HoldRes>;
type LinkedCol = ReturnType<typeof lg.collectLinkedRounds>;

function linkedAuthors(i: Input, col: LinkedCol, st: PassOut, ctx: Ctx, run: Run): StrSet {
  const forRef = i.ports.authorRunsForRef;
  if (forRef === undefined) throw new Defer("linked issue author runs port required");
  const cap = truthy(i.a.cap_source);
  const out = new Set<string>(run.hasPr ? st.authors : i.ports.authorRuns(run.strict, cap));
  const refs = new Set([...(i.linked?.issueRefs ?? []), ...col.issues.map((x) => x.ref)]);
  for (const r of refs) for (const id of forRef(r, run.strict, cap)) out.add(id);
  const rows = [...col.pr, ...col.issues].map((x) => x.row);
  for (const id of i.ports.disqualifiedRuns(rows, ctx.catalog)) out.add(id);
  return out;
}

function runLinked(i: Input, entries: readonly Entry[], st: PassOut, ctx: Ctx, run: Run) {
  const cfg = i.linked;
  if (cfg === undefined) return { ignored: [] as Findings };
  const p = i.policy;
  const col =
    cfg.pr !== undefined && cfg.issues !== undefined
      ? { pr: [...cfg.pr], issues: [...cfg.issues] }
      : lg.collectLinkedRounds(entries, { ...p }, cfg.issueRefs ?? [], i.itemRef === null);
  if (col.issues.length === 0) return { ignored: [] as Findings };
  const authors = cfg.independence === undefined ? linkedAuthors(i, col, st, ctx, run) : st.authors;
  const ind = cfg.independence ?? { authors, verifies: i.ports.verify.qualifies };
  const lIn = { ...i, ...p, ...cfg, repo: p.repo ?? "", head: st.head, ...col, independence: ind };
  const r = lg.evaluateLinkedFindings({ ...lIn, options: { ...p.options } });
  if (r.kind === "clear") return { ignored: r.ignoredLinked };
  const stop = mkHold(r.stop, [...run.lines, ...r.lines], run.gi, r.ignoredLinked);
  return { ignored: r.ignoredLinked ?? [], hold: stop };
}

function initGateInputs(i: Input, available: string[] | null): Obj {
  const [{ a, policy: p }, s] = [i, i.prepared?.state];
  const { required, signal, options, attestation, legacyItem: association } = p;
  const a1 = { required, signal, options, attestation, available, association };
  const forge =
    s === undefined
      ? null
      : { repo: s.repo, target: s.target, base: s.base, base_ref: s.base_ref, head: s.head };
  const o = (k: string) => ld.optStr(a, k) ?? null;
  const [operation, risk, base, head] = [o("operation"), a.risk ?? null, o("base"), o("head")];
  return { ...a1, operation, risk, base, head, forge, receipt: i.prepared?.saved ?? null };
}

function identityHold(i: Input, st: PassOut, run: Run): HoldRes | null {
  const { a, policy: p, ports } = i;
  const need = st.reviews.length > 0 && st.ready.length === 0 && !p.required && p.signal === "none";
  if (!need || truthy(run.gi.waived_verification)) return null;
  const [base, fix] = [ld.optStr(a, "base") ?? null, ports.verify.fixCommand];
  const spec = { repoDir: i.repoDir, repo: p.repo ?? "", ref: p.ref, base, head: st.head };
  const cmd = fix?.(p.ref, base, st.head) ?? lg.landingFixCommand(a, spec);
  const act = `${ld.HOLD}obtain an independent review and record it with ${cmd}`;
  return mkHold(ld.hold("review-identity", act), run.lines, run.gi);
}

function implementationRuns(i: Input, run: Run): StrSet {
  const { policy: p, ports, a } = i;
  const { strict } = run;
  const cap = truthy(a.cap_source);
  const impl = new Set(run.hasPr ? ports.authorRuns(strict, cap) : []);
  if (p.legacyItem && run.hasPr) {
    if (!ports.authorRunsForRef)
      throw new ld.LandingError("check author runs for the legacy review");
    for (const id of ports.authorRunsForRef(p.legacyItem.ref, strict, cap)) impl.add(id);
  }
  return impl;
}

function legacyAdvice(
  i: Input,
  r0: Omit<rg.LandingRowsInput, "holdOnly">,
  strict: boolean,
  catalog: () => unknown,
  gi: Obj,
  canonical: Rows,
  impl: StrSet,
): HoldRes | null {
  const { policy: p, ports, a } = i;
  const cap = truthy(a.cap_source);
  if (i.itemRef !== null && !p.legacyItem && ports.authorRunsForRef && i.capRecovery === null) {
    const base = ld.optStr(a, "base")?.toLowerCase(),
      head = ld.optStr(a, "head")?.toLowerCase();
    const exact = canonical.filter((r) => r.base === base && r.head === head);
    const blocked = ports.disqualifiedRuns(exact, catalog);
    if (exact.some((r) => !impl.has(String(r.run_id)) && !blocked.includes(String(r.run_id))))
      return null;
    const excluded = (ref: string, row: Row) => {
      const id = String(row.run_id);
      return (
        ports.authorRuns(strict, cap).has(id) ||
        ports.authorRunsForRef?.(ref, strict, cap).has(id) === true ||
        ports.disqualifiedRuns([row], catalog).includes(id)
      );
    };
    const hit = rg.legacyCandidate({ ...r0, holdOnly: false }, base, head, excluded);
    if (hit && base !== undefined && head !== undefined) {
      const repo = p.repo ?? "";
      const line = `legacy review: ${hit.run} repo=${repo} ref=${hit.ref} head=${head}`;
      const fragment = `{"${p.ref}": {"repo": ${JSON.stringify(repo)}, "ref": ${JSON.stringify(hit.ref)}}}`;
      const cmd = lg.landingFixCommand(a, { repoDir: i.repoDir, repo, ref: p.ref, base, head });
      const action =
        ld.HOLD +
        `ask the owner to add ${fragment} to preferences.review.legacy_item_refs in base assets.yaml and rerun land-check, or record a fresh independent review with ${cmd}`;
      return mkHold(ld.hold("review-evidence", action, false), [line], gi);
    }
  }
  return null;
}

export function landingReviewEvidence(i: Input): LandingReviewEvidenceResult {
  const { a, policy: p, ports } = i;
  lg.sanitizeValue([a, p.options, p.legacyItem, i.prepared]);
  const limitRun = typeof a._limit_run === "string" && a._limit_run !== "" ? a._limit_run : null;
  const available = lg.reviewDiscovery(a);
  const gi = initGateInputs(i, available);
  if (p.required && (!truthy(p.repo) || !ld.named(a, "base"))) {
    const s = ld.hold("missing-range", `${ld.HOLD}pass --base and a canonical repo name`);
    return mkHold(s, [], gi);
  }
  const strict = p.signal !== "none" || ld.optStr(a, "base") !== undefined;
  const cat: { loaded: boolean; v: unknown } = { loaded: false, v: null };
  let receipts: AuthorFn | null = null;
  const catalog = () => (cat.loaded ? cat.v : ((cat.loaded = true), (cat.v = ports.loadCatalog())));
  const authorFor: AuthorFn = (b, h) => (receipts ??= ports.authorReceipts())(b, h);
  const run: Run = { chain: {}, gi, lines: [], limitRun, strict, hasPr: false };
  let [st, ignoredLinked]: [PassOut | undefined, Findings] = [undefined, []];
  try {
    if (truthy(a._limit_run) && typeof a._limit_run !== "string")
      throw new ld.LandingError("repair the review run identifier and rerun land-check");
    const entries = ports.readEntries(strict, p.required);
    const options: rg.LandingRowsInput["options"] = { ...p.options };
    const r0 = {
      ...p,
      options,
      legacyItem: p.legacyItem ? { ref: p.legacyItem.ref } : null,
      planRef: p.planRef,
      entries,
      validate: p.required,
      legacy: i.itemRef === null,
    };
    const read = (names: StrSet, holdOnly: boolean) => rg.landingRows({ ...r0, names, holdOnly });
    const [trusted, all] = [read(p.trustedNames, false), read(p.names, true)];
    run.hasPr = all.length > 0;
    const impl = implementationRuns(i, run);
    const advice = legacyAdvice(i, r0, strict, catalog, gi, all, impl);
    if (advice) return advice;
    const ctx: Ctx = { catalog, authorFor, impl };
    const first = runPass(all, i, ctx, run);
    if ("kind" in first) return first;
    const last = sameSets(p.names, p.trustedNames) ? first : runPass(trusted, i, ctx, run);
    if ("kind" in last) return last;
    st = last;
    const lk = runLinked(i, entries, st, ctx, run);
    if (lk.hold !== undefined) return lk.hold;
    ignoredLinked = lk.ignored;
  } catch (err) {
    return handleError(err, i, gi, run.lines);
  }
  const idHold = identityHold(i, st, run);
  if (idHold !== null) return idHold;
  Object.assign(gi, { rows: st.rows, reviewed_head: st.head });
  const disclosureRows = st.classified.filter((_, idx) => !st.errs.has(idx + 1));
  const evA = { disclosureRows, available, catalog: cat.v, rebaseErrors: st.errs };
  const evidence = { ...evA, rows: st.rows, head: st.head, ready: st.ready, chain: run.chain };
  return { kind: "evidence", evidence, gateInputs: gi, lines: run.lines, ignoredLinked };
}
