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
type AuthorFn = (b: string, h: string) => Row | null;
type Findings = readonly NonNullable<rf.FindingsHold["ignoredLinked"]>[number][];
type YamlMap = vg.CheckVerificationInput["approvalAssets"];
type Ctx = { catalog: () => unknown; authorFor: AuthorFn; impl: StrSet };
type Run = { chain: Obj; gi: Obj; lines: string[]; limitRun: Str };
type Lr = {
  reviews: readonly (readonly [number, Row])[];
  head: string;
  inheritedFindings: readonly Row[];
  lines: readonly string[];
};
type HoldRes = {
  kind: "hold";
  stop: ld.LandingStop;
  lines: string[];
  gateInputs: Obj;
  ignoredLinked?: Findings;
};
type FindingsPorts = Pick<
  rf.HoldFindingsInput,
  "rebasedResolutionAction" | "recoveryCommands" | "reviewAdvisory"
>;
type LinkedKeys = "pr" | "issues" | "foreign" | "independence" | "fixCommand";
type LinkedCfg = Partial<Pick<rf.LinkedGateInput, LinkedKeys>> & { issueRefs?: readonly string[] };
type Input = LandingReviewEvidenceInput;
const hasRange = (r: Row) => ["scope", "old_base", "old_head"].some((k) => Object.hasOwn(r, k));
const sameSets = (l: StrSet, r: StrSet) => l.size === r.size && [...l].every((x) => r.has(x));
function mkHold(stop: ld.LandingStop, lines: string[], gateInputs: Obj, ig?: Findings): HoldRes {
  return ig !== undefined
    ? { kind: "hold", stop, lines, gateInputs, ignoredLinked: ig }
    : { kind: "hold", stop, lines, gateInputs };
}

export class LandingAdviceError extends ld.LandingError {
  readonly steps: readonly string[];
  constructor(message: string, steps: readonly string[] = []) {
    super(message);
    this.steps = steps;
  }
}
export type EvidenceProjection = { requestTarget: unknown } & Record<
  "unresolvedItems" | "sameItems" | "hasCapDecision",
  boolean
>;
export type LandingReviewEvidencePorts = {
  readEntries: (strict: boolean, validate: boolean) => readonly Entry[];
  authorRuns: (strict: boolean, capSource: boolean) => StrSet;
  disqualifiedRuns: (rows: readonly Row[], catalog: () => unknown) => readonly string[];
  classifyResolutions: (rows: readonly Row[], authors: StrSet) => readonly Row[];
  loadCatalog: () => unknown;
  authorReceipts: () => AuthorFn;
  checkedRangeDiffs: (rows: readonly Row[], ctx: Ctx) => ErrMap;
  landingReview: (rows: readonly Row[], allow: boolean, errs: ErrMap, chain: Obj, ctx: Ctx) => Lr;
  verify: vg.VerificationPorts;
  findings: FindingsPorts;
  evidenceProjection?: (() => EvidenceProjection | null) | undefined;
};
type PolicyFields = Pick<rg.LandingRowsInput, "ref" | "names" | "trustedNames" | "aliases"> &
  Pick<vg.CheckVerificationInput, "options" | "approvalAssets"> & {
    repo: Str;
    required: boolean;
    signal: string;
    attestation: unknown;
    legacyItem: { repo: string; ref: string } | null;
    assets: YamlMap;
  };
export type LandingReviewEvidenceInput = Pick<
  vg.CheckVerificationInput,
  "a" | "repoDir" | "defaultAssets" | "itemRef" | "clearing"
> &
  Record<"localTip" | "capRecovery", Str> & {
    prepared: (ld.Prepared & { saved?: ld.JsonObject | null }) | null;
    full: boolean;
    policy: PolicyFields;
    ports: LandingReviewEvidencePorts;
    linked?: LinkedCfg | undefined;
  };
type Ev = Record<"disclosureRows" | "rows" | "ready", Row[]> & {
  available: string[] | null;
  catalog: unknown;
  rebaseErrors: ErrMap;
  head: string;
  chain: Obj;
};
type EvRes = {
  kind: "evidence";
  evidence: Ev;
  gateInputs: Obj;
  lines: string[];
  ignoredLinked: Findings;
};
export type LandingReviewEvidenceResult = EvRes | HoldRes;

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
    return mkHold(s, [], gi);
  }
  if (!(err instanceof ld.LandingError) && !(err instanceof MalformedRowError)) throw err;
  const [cap, steps] = [i.capRecovery, err instanceof LandingAdviceError ? err.steps : []];
  const hasCap = cap !== null && cap !== "";
  const adv = i.a.plan === true || preference(i.policy.assets, "review.chain_plan") === "advisory";
  if (!hasCap && adv) i.ports.findings.reviewAdvisory?.(err.message, steps);
  const rec = !hasCap && steps.length > 0 ? steps.join(" && ") : undefined;
  const msg = ld.HOLD + (hasCap ? cap : err.message);
  const stop = ld.hold("review-evidence", msg, !isUnrecorded(i, hasCap));
  return mkHold(rec !== undefined ? { ...stop, recovery: rec } : stop, lines, gi);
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
  const { accepted, blocked } = rg.reviewDecisions(lr.reviews, p.options);
  const { rows, ready: rawReady } = rg.budgetReady(passRows, accepted, run.limitRun, i.capRecovery);
  let ready = rawReady;
  const shared = { ...i, ...p, repo: p.repo ?? "" };
  if (classified.some((r) => Object.hasOwn(r, "unexecuted"))) {
    const leg = p.legacyItem?.ref ?? null;
    const head = lr.head;
    const vBase = { ...shared, ...ports.verify, legacyItemRef: leg, rows: classified, accepted };
    const v = vg.checkLandingVerification({
      ...vBase,
      head,
      rebaseErrors: errs,
      authorFor: ctx.authorFor,
    });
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
    const fBase = { ...shared, ...ports.findings, current, verified, chainPlan, blocked };
    const h = rf.holdReviewFindings({ ...fBase, inherited: lr.inheritedFindings });
    return mkHold(h.stop, [...run.lines, ...h.lines], run.gi);
  }
  return { rows, classified, reviews: lr.reviews, ready, head: lr.head, errs, authors };
}

function runLinked(i: Input, entries: readonly Entry[], head: string, authors: StrSet, run: Run) {
  const cfg = i.linked;
  if (cfg === undefined) return { ignored: [] as Findings };
  const p = i.policy;
  const col =
    cfg.pr !== undefined && cfg.issues !== undefined
      ? { pr: cfg.pr, issues: cfg.issues }
      : lg.collectLinkedRounds(entries, p, cfg.issueRefs ?? [], i.itemRef === null);
  if (col.issues.length === 0) return { ignored: [] as Findings };
  const independence = cfg.independence ?? { authors, verifies: i.ports.verify.qualifies };
  const lIn = { ...i, ...p, ...cfg, repo: p.repo ?? "", head, ...col, independence };
  const r = lg.evaluateLinkedFindings(lIn);
  if (r.kind === "clear") return { ignored: r.ignoredLinked };
  const stop = mkHold(r.stop, [...run.lines, ...r.lines], run.gi, r.ignoredLinked);
  return { ignored: r.ignoredLinked ?? [], hold: stop };
}

function initGateInputs(i: Input, available: string[] | null): Obj {
  const { a, policy: p } = i;
  const s = i.prepared?.state;
  const { required, signal, options, attestation, legacyItem: association } = p;
  const gi: Obj = { required, signal, options, attestation, available, association };
  const forge =
    s !== undefined
      ? { repo: s.repo, target: s.target, base: s.base, base_ref: s.base_ref, head: s.head }
      : null;
  const [operation, risk] = [ld.optStr(a, "operation") ?? null, a.risk ?? null];
  const [base, head] = [ld.optStr(a, "base") ?? null, ld.optStr(a, "head") ?? null];
  return Object.assign(gi, {
    operation,
    risk,
    base,
    head,
    forge,
    receipt: i.prepared?.saved ?? null,
  });
}

type PassOut = Exclude<ReturnType<typeof runPass>, HoldRes>;

function identityHold(i: Input, st: PassOut, run: Run): HoldRes | null {
  const { a, policy: p, ports } = i;
  const need = st.reviews.length > 0 && st.ready.length === 0 && !p.required && p.signal === "none";
  if (!need || truthy(run.gi.waived_verification)) return null;
  const [base, fix] = [ld.optStr(a, "base") ?? null, ports.verify.fixCommand];
  const spec = { repoDir: i.repoDir, repo: p.repo ?? "", ref: p.ref, base, head: st.head };
  const cmd = fix !== undefined ? fix(p.ref, base, st.head) : lg.landingFixCommand(a, spec);
  const act = `${ld.HOLD}obtain an independent review and record it with ${cmd}`;
  return mkHold(ld.hold("review-identity", act), run.lines, run.gi);
}

export function landingReviewEvidence(i: Input): LandingReviewEvidenceResult {
  const { a, policy: p, ports } = i;
  lg.sanitizeValue([a, p.options, p.legacyItem, i.prepared]);
  if (truthy(a._limit_run) && typeof a._limit_run !== "string") throw new Defer("bad _limit_run");
  const limitRun = typeof a._limit_run === "string" && a._limit_run !== "" ? a._limit_run : null;
  const available = lg.reviewDiscovery(a);
  const gi = initGateInputs(i, available);
  if (p.required && (!truthy(p.repo) || !ld.named(a, "base"))) {
    const s = ld.hold("missing-range", `${ld.HOLD}pass --base and a canonical repo name`);
    return mkHold(s, [], gi);
  }
  const strict = p.signal !== "none" || ld.optStr(a, "base") !== undefined;
  let [catLoaded, catVal, receipts]: [boolean, unknown, AuthorFn | null] = [false, null, null];
  const catalog = () => (catLoaded ? catVal : ((catLoaded = true), (catVal = ports.loadCatalog())));
  const authorFor: AuthorFn = (b, h) => (receipts ??= ports.authorReceipts())(b, h);
  const run: Run = { chain: {}, gi, lines: [], limitRun };
  let st: PassOut | undefined;
  let ignoredLinked: Findings = [];
  try {
    const entries = ports.readEntries(strict, p.required);
    const baseRead = { ...p, entries, validate: p.required, legacy: i.itemRef === null };
    const read = (names: StrSet, holdOnly: boolean) =>
      rg.landingRows({ ...baseRead, names, holdOnly });
    const [trusted, all] = [read(p.trustedNames, false), read(p.names, true)];
    const impl =
      all.length > 0 ? ports.authorRuns(strict, truthy(a.cap_source)) : new Set<string>();
    const ctx: Ctx = { catalog, authorFor, impl };
    for (const passRows of sameSets(p.names, p.trustedNames) ? [all] : [all, trusted]) {
      const next = runPass(passRows, i, ctx, run);
      if ("kind" in next) return next;
      st = next;
    }
    if (st === undefined) throw new Defer("no review pass");
    const lk = runLinked(i, entries, st.head, st.authors, run);
    if (lk.hold !== undefined) return lk.hold;
    ignoredLinked = lk.ignored;
  } catch (err) {
    return handleError(err, i, gi, run.lines);
  }
  const idHold = identityHold(i, st, run);
  if (idHold !== null) return idHold;
  Object.assign(gi, { rows: st.rows, reviewed_head: st.head });
  const disclosureRows = st.classified.filter((_, idx) => !st.errs.has(idx + 1));
  const evA = { disclosureRows, available, catalog: catVal, rebaseErrors: st.errs };
  const evidence: Ev = { ...evA, rows: st.rows, head: st.head, ready: st.ready, chain: run.chain };
  return { kind: "evidence", evidence, gateInputs: gi, lines: run.lines, ignoredLinked };
}
