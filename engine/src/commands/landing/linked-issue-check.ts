// Production landing adapter for pure PR->issue edge verification (#1716, #618).
import { cleanRef } from "../../projection/clean-ref.ts";
import * as rev from "../review/entry.ts";
import * as lie from "../review/linked-issue-edge.ts";
import { Defer } from "../review/report-text.ts";
import { asPyRow, decodeRow, rowDigest } from "../review/round-scope.ts";
import { derive, type SourceRow } from "../shared/identity-sources.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";

type Ns = Record<string, unknown>;
type LinkedRecoveryDecision =
  | { readonly kind: "none" }
  | { readonly kind: "stop"; readonly result: readonly [number, null, null] }
  | { readonly kind: "issue"; readonly target: string };
type PreparedLike = ld.Prepared & { saved?: ld.JsonObject | null };
type EvalRes = lie.EvaluateLinkedIssueEdgeResult;
type RecheckRes = lie.RecheckLinkedIssueEdgeResult;
type HoldFn = (reason: string, action: string) => number;
type GuardInput = {
  readonly a: Ns;
  readonly prepared: PreparedLike | null;
  readonly repo: string | null;
  readonly aliases: ld.Aliases;
};
type RecheckGuardInput = GuardInput & {
  readonly ledgerPath: string;
  readonly entries?: readonly rev.Entry[] | undefined;
};

/** @public */
export type LandingLinkedIssueContext = {
  readonly a: Ns;
  readonly prepared: PreparedLike | null;
  readonly policy: { readonly repo: string | null; readonly aliases: ld.Aliases };
  readonly entries: readonly rev.Entry[];
  readonly evHead?: string | undefined;
};
/** @public */
export type LandingLinkedIssueEvaluation = EvalRes & {
  readonly active: boolean;
  readonly result: EvalRes;
  readonly liveSource: lie.IssueLinkSource;
  readonly liveLinks: readonly string[];
  readonly prTarget: string;
  readonly verifiedBase: string | null;
  readonly verifiedHead: string | null;
};
/** @public */
export type LandingLinkedIssueRecheck = {
  readonly result: RecheckRes;
  readonly granted: boolean;
  readonly edge: lie.LinkedIssueEdge | null;
  readonly possibleBlockers: readonly string[];
  readonly hasPossibleBlockers: boolean;
  readonly reasonCode: RecheckRes["reasonCode"];
  readonly shouldHold: boolean;
};
export type LinkedIssueEvidenceGuard = {
  readonly hold: number | null;
  readonly isVerified: (raw: f.PyObject) => boolean;
};

const SKIP = new Set<unknown>(["gate", "usage", "quota-sample", "identity-correction"]);
const BLOCKING = new Set(["findings", "blocking", "blocked", "fail", "failed", "redesign"]);
const INITIAL = new WeakMap<object, LandingLinkedIssueEvaluation>();
const NO_VERIFY = (): boolean => false;
const str = (r: f.PyObject, k: string) =>
  typeof r.get(k) === "string" ? (r.get(k) as string) : undefined;
const isReadErr = (e: unknown) =>
  e instanceof rev.LedgerAccessError ||
  e instanceof rev.MalformedRowError ||
  e instanceof f.PyOSError;
function isBlocking(r: f.PyObject): boolean {
  const findings = r.get("findings");
  return (
    r.get("blocking") === true ||
    BLOCKING.has((str(r, "result") ?? "").toLowerCase()) ||
    (f.isList(findings) && findings.length > 0)
  );
}
const isEligible = (r: f.PyObject, blk: boolean) =>
  !blk &&
  r.get("event") === "review-round" &&
  r.get("result") === "clean" &&
  r.get("is_foreign_clean") !== true &&
  r.get("foreign_clean") !== true &&
  r.get("dirty") !== true;

function deriveRowSource(raw: f.PyObject, position: number, digest: string): SourceRow {
  const dec = decodeRow(raw);
  const id = dec?.[2];
  if (dec?.[0] === "legacy" && !raw.has("ref_identity") && id !== undefined) {
    if (Array.from(id).length < 64 && cleanRef(id) === id) {
      const copy = new Map(raw);
      const local = { version: 1, kind: "local", namespace: dec[1], local_id: id };
      copy.set("ref_identity", asPyRow(local));
      return derive(copy, () => decodeRow(copy), { position, digest });
    }
  }
  return derive(raw, () => dec, { position, digest });
}

/** @public Classify landing forge link provenance matching `orch_identity_shadow_router.py:609-613`. */
export function landingLiveSource(a: Ns): lie.IssueLinkSource {
  if (ld.named(a, "forge_state")) return lie.classifyLiveSource("forge_state");
  const ad = ld.optStr(a, "adapter");
  const src = ad === "github" ? "github" : ld.named(a, "adapter") ? "adapter" : null;
  return lie.classifyLiveSource(src);
}

/** @public Adapt raw ledger entries into pure `LinkedIssueRow` records matching `orch_identity_scope_io.py`. */
export function adaptLinkedIssueRows(entries: readonly rev.Entry[]): readonly lie.LinkedIssueRow[] {
  const out: lie.LinkedIssueRow[] = [];
  for (const [position, raw] of entries) {
    if (SKIP.has(raw.get("event")) || raw.get("component") === "skill:agent-orchestration")
      continue;
    const [digest, blocking] = [rowDigest(raw), isBlocking(raw)];
    const [base, head, rawRef] = [str(raw, "base"), str(raw, "head"), str(raw, "ref")];
    const src = deriveRowSource(raw, position, digest);
    const row = { keys: src.keys, derivation: src.derivation };
    const meta = { row, event: str(raw, "event") ?? "unknown", base, head, digest, position };
    out.push({ ...meta, rawRef, eligibleReview: isEligible(raw, blocking), blocking });
  }
  return out;
}

const linkedIssueList = (a: Ns, prep: PreparedLike | null): readonly string[] | undefined =>
  prep?.state.linked_issues ??
  (Array.isArray(a["_linked_issues"]) ? (a["_linked_issues"] as readonly string[]) : undefined);

function targetOf(a: Ns, prep: PreparedLike | null, expected?: string): string | null {
  const fRef = prep ? ld.forgeRef(prep.item) : undefined;
  const cands = [prep?.state.target, fRef, ld.optStr(a, "target")];
  const exp = expected === undefined ? undefined : lie.parseCanonicalIssueTarget(expected);
  if (exp !== undefined)
    for (const c of cands) {
      if (c === undefined) continue;
      const p = lie.parseCanonicalIssueTarget(c);
      if (p === undefined || p.policyRepo !== exp.policyRepo || p.policyItem !== exp.policyItem)
        return c;
    }
  return cands.find((c) => c !== undefined) ?? null;
}

function headOf(a: Ns, prep: PreparedLike | null, evH?: string, exp?: string): string | null {
  const cands = [prep?.state.head, ld.optStr(a, "head"), evH];
  if (exp !== undefined)
    for (const c of cands) if (c !== undefined && c.toLowerCase() !== exp) return c;
  return cands.find((c) => c !== undefined) ?? null;
}

function plausibleTargets(prT: string | null, links: readonly string[]): lie.ParsedIssueTarget[] {
  const pr = prT === null ? undefined : lie.parseCanonicalIssueTarget(prT);
  if (pr === undefined) return [];
  const [seen, out] = [new Set<string>(), [] as lie.ParsedIssueTarget[]];
  for (const raw of links) {
    const p = lie.parseCanonicalIssueTarget(raw);
    if (p === undefined || p.policyRepo !== pr.policyRepo || p.policyItem === pr.policyItem)
      continue;
    const key = `${p.policyRepo}\0${p.policyItem}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(p);
    }
  }
  return out;
}

function resolveProject(repo: string | null, aliases: ld.Aliases): string | undefined {
  if (repo === null || repo.trim() === "") return undefined;
  let cur = repo;
  for (const seen = new Set<string>(); aliases.has(cur) && !seen.has(cur);) {
    seen.add(cur);
    const next = aliases.get(cur);
    if (next === undefined || next.trim() === "") break;
    cur = next;
  }
  return cur;
}

function tryRead(read: () => readonly rev.Entry[]): readonly rev.Entry[] | null {
  try {
    return read();
  } catch (err) {
    if (isReadErr(err)) return null;
    throw err;
  }
}

/** @public Evaluate live PR->issue edge and blockers during landing review evidence. */
export function evaluateLandingLinkedIssues(
  ctx: LandingLinkedIssueContext,
): LandingLinkedIssueEvaluation {
  const [liveSource, rawLinks] = [landingLiveSource(ctx.a), linkedIssueList(ctx.a, ctx.prepared)];
  const [liveLinks, prTarget] = [rawLinks ?? [], targetOf(ctx.a, ctx.prepared) ?? ""];
  const verifiedBase = ld.optStr(ctx.a, "base") ?? ctx.prepared?.state.base ?? null;
  const verifiedHead = headOf(ctx.a, ctx.prepared, ctx.evHead);
  const rows = liveLinks.length > 0 ? adaptLinkedIssueRows(ctx.entries) : [];
  const a1 = { prTarget, prProject: ctx.policy.repo, verifiedBase, verifiedHead };
  const a2 = { liveLinks: rawLinks ?? null, liveSource, rows, aliases: ctx.policy.aliases };
  const result = lie.evaluateLinkedIssueEdge({ ...a1, ...a2, reader: "linked_issue" });
  const snap = { active: liveLinks.length > 0, result, liveSource, liveLinks: [...liveLinks] };
  return { ...result, ...snap, prTarget, verifiedBase, verifiedHead };
}

/** @public Recheck an initial linked-issue evaluation at execution time and fail closed on drift or blockers. */
export function recheckLandingLinkedIssues(
  initial: LandingLinkedIssueEvaluation,
  ctx: LandingLinkedIssueContext,
): LandingLinkedIssueRecheck {
  const [executionSource, rawLinks] = [
    landingLiveSource(ctx.a),
    linkedIssueList(ctx.a, ctx.prepared),
  ];
  const executionTarget = targetOf(ctx.a, ctx.prepared, initial.edge?.prTarget);
  const executionBase = ld.optStr(ctx.a, "base") ?? ctx.prepared?.state.base ?? null;
  const executionHead = headOf(ctx.a, ctx.prepared, ctx.evHead, initial.edge?.head);
  const allLinks = [...initial.liveLinks, ...(rawLinks ?? [])];
  const rows = initial.granted || allLinks.length > 0 ? adaptLinkedIssueRows(ctx.entries) : [];
  const init = {
    granted: initial.granted,
    edge: initial.edge,
    possibleBlockers: initial.possibleBlockers,
    hasPossibleBlockers: initial.hasPossibleBlockers,
  };
  const r1 = { initial: init, executionTarget, executionBase, executionHead };
  const r2 = { executionLiveLinks: rawLinks ?? null, executionSource, rows };
  const result = lie.recheckLinkedIssueEdge({
    ...r1,
    ...r2,
    aliases: ctx.policy.aliases,
    reader: "linked_issue_recheck",
  });
  if (initial.granted) {
    const { granted, edge, possibleBlockers, hasPossibleBlockers, reasonCode } = result;
    const shouldHold = !granted || hasPossibleBlockers;
    return { result, granted, edge, possibleBlockers, hasPossibleBlockers, reasonCode, shouldHold };
  }
  const proj = resolveProject(ctx.policy.repo, ctx.policy.aliases);
  const targets = plausibleTargets(executionTarget ?? initial.prTarget, allLinks);
  const live =
    proj === undefined
      ? []
      : lie.collectLinkedIssueBlockers(rows, targets, proj, ctx.policy.aliases);
  const possibleBlockers = [...new Set([...result.possibleBlockers, ...live])];
  const hasPossibleBlockers = possibleBlockers.length > 0;
  const reasonCode = hasPossibleBlockers ? "possible_blocker" : result.reasonCode;
  const tail = {
    possibleBlockers,
    hasPossibleBlockers,
    reasonCode,
    shouldHold: hasPossibleBlockers,
  };
  return { result, granted: false, edge: null, ...tail };
}

function blockerHold(a: Ns, ev: LandingLinkedIssueEvaluation, hold: HoldFn): number {
  if (!ld.withoutPython()) throw new Defer("linked-issue blocker");
  const msg = `${ld.HOLD}resolve blocking linked-issue findings (${ev.possibleBlockers.join(", ")}) and rerun ${ld.landCheckCommand(a)}`;
  return hold("review-identity", msg);
}

/** `nodeReviewEvidence` hook: evaluate live linked-issue edge and hold closed on blockers (zero writes). */
export function evidenceLinkedIssueGuard(
  inp: GuardInput,
  readEntries: () => readonly rev.Entry[],
  hold: HoldFn,
): LinkedIssueEvidenceGuard {
  const { a, prepared, repo, aliases } = inp;
  const links = linkedIssueList(a, prepared);
  if (links === undefined || links.length === 0) {
    if (a["_revalidate_only"] !== true) INITIAL.delete(a);
    return { hold: null, isVerified: NO_VERIFY };
  }
  const entries = tryRead(readEntries);
  if (entries === null) return { hold: null, isVerified: NO_VERIFY };
  const ev = evaluateLandingLinkedIssues({ a, prepared, policy: { repo, aliases }, entries });
  if (a["_revalidate_only"] !== true || !INITIAL.has(a)) INITIAL.set(a, ev);
  if (ev.hasPossibleBlockers) {
    return { hold: blockerHold(a, ev, hold), isVerified: NO_VERIFY };
  }
  if (ev.granted) {
    const digests = new Set([ev.edge.implementationDigest, ev.edge.reviewDigest]);
    return { hold: null, isVerified: (raw) => digests.has(rowDigest(raw)) };
  }
  return { hold: null, isVerified: NO_VERIFY };
}

/** `nodeApprovedLanding` hook: recheck linked-issue edge against execution coordinates (zero writes). */
export function approvedLinkedIssueRecheck(
  inp: RecheckGuardInput,
  evHead: string,
  hold: HoldFn,
): number | null {
  const { a, prepared, repo, aliases, ledgerPath } = inp;
  const initial = INITIAL.get(a);
  if (initial === undefined) return null;
  const entries = tryRead(() => inp.entries ?? rev.ledgerEntries(ledgerPath, { strict: false }));
  if (entries === null)
    return hold("review-ledger", `${ld.HOLD}restore access to the review ledger`);
  const recheck = recheckLandingLinkedIssues(initial, {
    a,
    prepared,
    policy: { repo, aliases },
    entries,
    evHead,
  });
  if (!recheck.shouldHold) return null;
  const detail = recheck.hasPossibleBlockers
    ? `resolve blocking linked-issue findings (${recheck.possibleBlockers.join(", ")})`
    : `linked-issue edge failed recheck (${recheck.reasonCode ?? "drift"})`;
  return hold("review-identity", `${ld.HOLD}${detail}; rerun ${ld.landCheckCommand(a)}`);
}

/** `orch_landing_once.linked_recovery` decision: none, blocker stop, or verified issue target. */
export function resolveLinkedIssueRecovery(
  inp: GuardInput,
  entries: readonly rev.Entry[],
  hold: HoldFn,
): LinkedRecoveryDecision {
  const { a, prepared, repo, aliases } = inp;
  const links = linkedIssueList(a, prepared);
  if (links === undefined || links.length === 0) return { kind: "none" };
  const ev = evaluateLandingLinkedIssues({ a, prepared, policy: { repo, aliases }, entries });
  if (ev.hasPossibleBlockers) {
    return { kind: "stop", result: [blockerHold(a, ev, hold), null, null] };
  }
  return ev.granted ? { kind: "issue", target: ev.edge.issueTarget } : { kind: "none" };
}
