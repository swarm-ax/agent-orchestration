// The exact-range plan transfer (A3 refSw), matching Python's evaluate_plan_refsw.
import { isAscii, isPrintable, shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex as rx } from "../../parity/regex.ts";
import type { Entry } from "../review/ledger-read.ts";
import { isCommitSha, isTelemetry, reviewCommit, type Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { catalogFile } from "../review/review-identity.ts";
import { given, landCheckCommand, optStr, type LandArgs } from "./command.ts";
import { parseForgeItem, policyForgeRepo } from "./forge-item.ts";
import { aliasRepo, type Aliases } from "./identity.ts";
import { isPlainRef } from "./plain-ref.ts";

type PlanPolicy = {
  readonly repo: string | null;
  readonly ref: string;
  readonly aliases: Aliases;
  readonly legacyItem: unknown;
  readonly signal: string;
  readonly required: boolean;
};

const INVALID =
  "hold landing; pass a local plan label with --plan-ref, --adapter and --target HOST/REPO#NUMBER";
const DISCOVERY_OMIT =
  "operation receipt write_receipt adapter forge_state target merge_method".split(" ");
const SHORT = rx(String.raw`^(?:pr[-_ #]+|#)?[0-9]+\Z`, "i");
const FLAT = rx("^https?:-", "i");
const BRANCH = rx(String.raw`^[A-Za-z0-9_./-]+\Z`);
const HTTPS_REMOTE = rx(String.raw`^https?://([^/@]+@)?([^/\s]+/[^\s]+?)(?:\.git)?/*\Z`, "i");
const SSH_SCHEME_REMOTE = rx(
  String.raw`^ssh://(?:[^/@]+@)?([^/:\s]+)(?::[0-9]+)?/([^\s]+?)(?:\.git)?/*\Z`,
  "i",
);
const SCP_REMOTE = rx(String.raw`^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):([^\s]+?)(?:\.git)?/*\Z`);
const TARGET_SHAPE = rx(
  String.raw`^(?:[a-z0-9]+(?:-[a-z0-9]+)*\.)+[a-z0-9]+/(?:[A-Za-z0-9_~-]+/)+[A-Za-z0-9_~-]+#[1-9][0-9]*\Z`,
);
const ALLOWED_LIVE_KEYS = new Set(
  "repo target base_ref base head draft body linked_issues title url state merged merge_state_status mergeable checks review_decision reviews labels updated_at".split(
    " ",
  ),
);

const claim = (ref: string) =>
  ref.includes("#") || ref.includes("://") || FLAT.test(ref) || SHORT.test(ref);
const safe = (ref: string) => ref.length > 0 && ref.trim() === ref && isPrintable(ref);
const local = (ref: string) => isAscii(ref) && isPlainRef(ref) && !claim(ref);

export type PlanTransferContext = {
  readonly git?: Git;
  readonly repoDir?: string;
  readonly ledgerPath?: string;
  readonly catalogPath?: string;
};

type PlanReview = {
  readonly index: number;
  readonly head: string;
  readonly dirty: unknown;
  readonly hasCandidate: boolean;
};

type PlanScope = {
  readonly localId: string;
  readonly project: string;
  readonly base: string;
  readonly head: string;
  readonly chainTip: string;
  readonly reviewedHeads: ReadonlySet<string>;
  readonly streamIndex: number;
  readonly unverifiedEvidence: boolean;
};

export function planRefArgumentHold(a: LandArgs): string | undefined {
  const label = optStr(a, "plan_ref");
  if (label === undefined) return undefined;
  if (
    !given(a, "adapter") ||
    given(a, "forge_state") ||
    (isAscii(label) && (claim(label) || !safe(label))) ||
    !given(a, "target")
  )
    return INVALID;
  if (
    !local(label) ||
    !TARGET_SHAPE.test(optStr(a, "target") ?? "") ||
    optStr(a, "clear_followup") !== undefined
  )
    throw new Defer("plan transfer argument shape");
  return undefined;
}

function remoteRepoSlug(url: string): string | undefined {
  const https = HTTPS_REMOTE.exec(url);
  if (https?.[2] !== undefined && https[2] !== "") return policyForgeRepo(https[2], "443");
  const ssh = SSH_SCHEME_REMOTE.exec(url);
  if (ssh?.[1] !== undefined && ssh[1] !== "" && ssh[2] !== undefined && ssh[2] !== "")
    return policyForgeRepo(`${ssh[1]}/${ssh[2]}`, "443");
  const scp = SCP_REMOTE.exec(url);
  if (scp?.[1] !== undefined && scp[1] !== "" && scp[2] !== undefined && scp[2] !== "")
    return policyForgeRepo(`${scp[1]}/${scp[2]}`, "443");
  return undefined;
}

function originMatchesRepo(git: Git, repo: string): boolean {
  const remotes = git(["remote"])
    .text.split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (!remotes.includes("origin")) return false;
  const rawUrl = git(["remote", "get-url", "--", "origin"]).text.trim();
  const normalized = remoteRepoSlug(rawUrl);
  return normalized !== undefined && normalized === policyForgeRepo(repo, "443");
}

function validatePlanPayload(raw: Entry[1]): void {
  raw.forEach((value, key) => {
    if (!ALLOWED_LIVE_KEYS.has(key)) throw new Defer("plan transfer live payload");
    if (key === "linked_issues") {
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
        throw new Defer("plan transfer live payload");
      return;
    }
    if (key === "body" && typeof value !== "string") throw new Defer("plan transfer live payload");
    if (key === "draft" && typeof value !== "boolean")
      throw new Defer("plan transfer live payload");
  });
  const branch = raw.get("base_ref");
  if (typeof branch !== "string" || !BRANCH.test(branch))
    throw new Defer("plan transfer live branch");
}

// Check the original response before prepareRange can fetch objects or report forge CI.
export function requirePlanProof(a: LandArgs, raw: Entry[1], git: Git): void {
  const target = optStr(a, "target") ?? "";
  const item = parseForgeItem(target);
  const rawRepo = raw.get("repo");
  if (
    !item ||
    target !== raw.get("target") ||
    typeof rawRepo !== "string" ||
    policyForgeRepo(item.repo, "443") !== policyForgeRepo(rawRepo, "443") ||
    a["ref"] !== target ||
    !originMatchesRepo(git, item.repo)
  )
    throw new Defer("plan transfer live identity");
  validatePlanPayload(raw);
  for (const key of ["base", "head"]) {
    const sha = raw.get(key);
    if (typeof sha !== "string" || !isCommitSha(sha) || reviewCommit(git, sha) !== sha)
      throw new Defer("plan transfer live commit");
  }
}

function localIdentity(row: Entry[1], aliases: Aliases): readonly [string, string] | undefined {
  const name = row.get("ref");
  const rawRepo = row.get("repo");
  if (typeof name !== "string" || !local(name) || typeof rawRepo !== "string") return undefined;
  const project = aliasRepo(rawRepo, aliases);
  if (project === null || project === "") return undefined;
  const id = row.get("ref_identity");
  if (
    id !== undefined &&
    (!(id instanceof Map) ||
      id.size !== 4 ||
      id.get("version") !== 1 ||
      id.get("kind") !== "local" ||
      id.get("local_id") !== name ||
      id.get("namespace") !== rawRepo)
  )
    return undefined;
  return [project, name];
}

function isAncestor(older: string, newer: string, git?: Git): boolean {
  if (older === newer) return true;
  if (!git) return false;
  return git(["merge-base", "--is-ancestor", older, newer]).code === 0;
}

function planSha(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase();
  return isCommitSha(lowered) ? lowered : undefined;
}

function localRange(row: Entry[1], aliases: Aliases) {
  const ident = localIdentity(row, aliases);
  const [base, head] = [planSha(row.get("base")), planSha(row.get("head"))];
  if (!ident || base === undefined || head === undefined || base === head) return undefined;
  return { project: ident[0], localId: ident[1], base, head };
}

function walkReviewChain(head: string, chain: readonly PlanReview[], git?: Git) {
  let [tip, unverifiedEvidence] = [head, false];
  const reviewedHeads = new Set<string>();
  for (const r of chain) {
    if (!isAncestor(tip, r.head, git)) return undefined;
    if (r.dirty !== false || r.hasCandidate) unverifiedEvidence = true;
    tip = r.head;
    reviewedHeads.add(r.head);
  }
  return { tip, reviewedHeads, unverifiedEvidence };
}

function indexPlanScopes(entries: readonly Entry[], aliases: Aliases, git?: Git) {
  const reviewsByPlan = new Map<string, PlanReview[]>();
  const scopes: PlanScope[] = [];
  for (let i = 0; i < entries.length; i++) {
    const row = entries[i]?.[1];
    if (!row || row.get("event") !== "review-round") continue;
    const range = localRange(row, aliases);
    if (!range) continue;
    const key = `${range.project}\0${range.localId}\0${range.base}`;
    const list = reviewsByPlan.get(key) ?? [];
    list.push({
      index: i,
      head: range.head,
      dirty: row.get("dirty"),
      hasCandidate: row.has("candidate_sha256"),
    });
    reviewsByPlan.set(key, list);
  }
  for (let i = 0; i < entries.length; i++) {
    const row = entries[i]?.[1];
    if (!row || row.get("event") !== "implementation") continue;
    const range = localRange(row, aliases);
    if (!range) continue;
    const chain = (
      reviewsByPlan.get(`${range.project}\0${range.localId}\0${range.base}`) ?? []
    ).filter((r) => r.index > i);
    const walked = chain.length > 0 ? walkReviewChain(range.head, chain, git) : undefined;
    if (!walked) continue;
    scopes.push({
      ...range,
      chainTip: walked.tip,
      reviewedHeads: walked.reviewedHeads,
      streamIndex: i,
      unverifiedEvidence: walked.unverifiedEvidence,
    });
  }
  return scopes;
}

function hasIndependentBoundary(
  entries: readonly Entry[],
  scope: PlanScope,
  targetRef: string,
  aliases: Aliases,
  git?: Git,
): boolean {
  const item = parseForgeItem(targetRef);
  if (!item) return false;
  const targetKey = `${policyForgeRepo(item.repo, "443")}#${item.itemId}`;
  for (let i = 0; i < entries.length; i++) {
    const row = entries[i]?.[1];
    if (!row || row.get("event") !== "implementation") continue;
    if (localIdentity(row, aliases) !== undefined) continue;
    const rawRef = row.get("ref");
    if (typeof rawRef !== "string") continue;
    const rowItem = parseForgeItem(rawRef);
    if (!rowItem || `${policyForgeRepo(rowItem.repo, "443")}#${rowItem.itemId}` !== targetKey)
      continue;
    const rawRepo = row.get("repo");
    if (aliasRepo(rawRepo, aliases) !== scope.project) continue;
    const [eBase, eHead] = [planSha(row.get("base")), planSha(row.get("head"))];
    if (eBase === undefined || eHead === undefined) continue;
    if (i < scope.streamIndex || eBase !== scope.base || !isAncestor(scope.head, eHead, git))
      return true;
  }
  return false;
}

function matchPlanCandidates(
  entries: readonly Entry[],
  scopes: readonly PlanScope[],
  targetRef: string,
  effBase: string,
  effHead: string,
  aliases: Aliases,
  git?: Git,
): readonly PlanScope[] {
  const matches: PlanScope[] = [];
  for (const scope of scopes) {
    if (
      effBase === scope.head ||
      effBase === scope.chainTip ||
      scope.reviewedHeads.has(effBase) ||
      (effBase !== scope.base && isAncestor(scope.head, effBase, git))
    )
      continue;
    if (effBase !== scope.base) continue;
    if (!isAncestor(scope.chainTip, effHead, git)) continue;
    if (hasIndependentBoundary(entries, scope, targetRef, aliases, git))
      throw new Defer("plan transfer forge boundary");
    matches.push(scope);
  }
  if (matches.length <= 1) return matches;
  const first = matches[0];
  if (!first) return matches;
  const samePlan = matches.every(
    (s) => s.project === first.project && s.localId === first.localId && s.base === first.base,
  );
  if (!samePlan) return matches;
  const ordered = [...matches].sort((a, b) => a.streamIndex - b.streamIndex);
  let strictChain = true;
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1];
    const curr = ordered[i];
    if (!prev || !curr || prev.head === curr.head || !isAncestor(prev.head, curr.head, git)) {
      strictChain = false;
      break;
    }
  }
  const tip = ordered.at(-1);
  return strictChain && tip ? [tip] : matches;
}

export function defaultPlanCatalog(catalogPath?: string): string {
  if (catalogPath !== undefined && catalogPath !== "") return catalogPath;
  const base = catalogFile(undefined);
  const slash = base.lastIndexOf("/");
  const dir = slash < 0 ? "." : slash === 0 ? "/" : base.slice(0, slash);
  return `${dir}/scripts/../catalog.yaml`;
}

function formatRefswHoldAction(
  planRef: string,
  newRef: string,
  base: string,
  head: string,
  ctx: PlanTransferContext,
): string {
  const repoDir = ctx.repoDir ?? "checkout";
  const ledger = ctx.ledgerPath ?? "ledger.jsonl";
  const catalog = defaultPlanCatalog(ctx.catalogPath);
  const cmd =
    "orch.py review-round --cap" +
    ` --repo-dir ${shellQuote(repoDir)}` +
    ' --repo-name "$CANONICAL_PROJECT"' +
    ` --ref ${shellQuote(planRef)}` +
    ` --base ${base}` +
    ` --head ${head}` +
    ` --ledger ${shellQuote(ledger)}` +
    ` --catalog ${shellQuote(catalog)}`;
  return `hold landing; local plan ${shellQuote(planRef)} overlaps ${shellQuote(newRef)}; run ${cmd}`;
}

export function planRepoIdentityHold(
  a: LandArgs,
  entries: readonly Entry[],
  aliases: Aliases,
  resolvedRepo: string | null,
  ctx: PlanTransferContext,
): string | undefined {
  const label = optStr(a, "plan_ref");
  if (label === undefined) return undefined;
  const [base, head] = [optStr(a, "base") ?? "", optStr(a, "head") ?? ""];
  const targetRef = optStr(a, "target") ?? optStr(a, "ref") ?? "";
  if (base === head || !isCommitSha(base) || !isCommitSha(head) || targetRef === "")
    return undefined;
  if (hasMalformedLedgerIdentity(entries)) return undefined;
  const scopes = indexPlanScopes(entries, aliases, ctx.git);
  const matches = matchPlanCandidates(entries, scopes, targetRef, base, head, aliases, ctx.git);
  if (matches.length !== 1) return undefined;
  const plan = matches[0];
  if (!plan || (resolvedRepo !== null && plan.project === resolvedRepo)) return undefined;
  return formatRefswHoldAction(plan.localId, targetRef, base, head, ctx);
}

function hasMalformedLedgerIdentity(entries: readonly Entry[]): boolean {
  for (const [, row] of entries) {
    const event = row.get("event");
    if (isTelemetry(event) || event === "friction") continue;
    if (row.has("ref_identity")) {
      const id = row.get("ref_identity");
      const rawRepo = row.get("repo");
      if (
        !(id instanceof Map) ||
        (id.get("kind") === "local" &&
          typeof rawRepo === "string" &&
          id.get("namespace") !== rawRepo)
      )
        return true;
    }
  }
  return false;
}

type Binding = { readonly label: string };
function resolveSinglePlan(
  plan: PlanScope,
  label: string,
  repo: string,
  ref: string,
  base: string,
  head: string,
  replay: LandArgs,
  ctx: PlanTransferContext,
): Binding | string {
  if (plan.project !== repo) return formatRefswHoldAction(plan.localId, ref, base, head, ctx);
  const retry = landCheckCommand(replay, ["--plan-ref", plan.localId], ["plan_ref"]);
  if (plan.base === base && plan.chainTip === head) {
    if (plan.unverifiedEvidence) throw new Defer("plan transfer ledger history");
    if (plan.localId === label) return { label };
    return `hold landing; local plan ${shellQuote(plan.localId)} overlaps ${shellQuote(ref)}; run ${retry}`;
  }
  return `${formatRefswHoldAction(plan.localId, ref, base, head, ctx)}; then run ${retry}`;
}

export function planBinding(
  a: LandArgs,
  p: PlanPolicy,
  entries: readonly Entry[],
  replay: LandArgs,
  ctx: PlanTransferContext = {},
): Binding | string | undefined {
  const label = optStr(a, "plan_ref");
  if (label === undefined) return undefined;
  const { repo, ref } = p;
  if (repo === null || repo === "" || p.legacyItem !== null || p.signal !== "none" || p.required)
    throw new Defer("plan transfer policy");
  const [base, head] = [optStr(a, "base") ?? "", optStr(a, "head") ?? ""];
  if (base === head || !isCommitSha(base) || !isCommitSha(head))
    throw new Defer("plan transfer range");
  if (hasMalformedLedgerIdentity(entries)) throw new Defer("plan transfer ledger identity");
  const scopes = indexPlanScopes(entries, p.aliases, ctx.git);
  const matches = matchPlanCandidates(entries, scopes, ref, base, head, p.aliases, ctx.git);
  if (matches.length === 1 && matches[0])
    return resolveSinglePlan(matches[0], label, repo, ref, base, head, replay, ctx);
  return (
    `hold landing; --plan-ref ${shellQuote(label)} is not the one plan reviewed for this range; find it with ` +
    landCheckCommand(replay, ["--plan"], DISCOVERY_OMIT)
  );
}
