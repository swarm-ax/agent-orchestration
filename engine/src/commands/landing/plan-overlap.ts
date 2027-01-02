// Read-only plan projection at identity admission, before queue detection and reviews.
import { shellQuote, pyStrip } from "../../commands-dispatch/pycompat.ts";
import type { Entry } from "../review/ledger-read.ts";
import { isCommitSha, type Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { landCheckCommand, optStr, type LandArgs } from "./command.ts";
import { aliasRepo, validRepoName, type Aliases } from "./identity.ts";
import { boundHistory, evidenceEvent, type PlanEvidence } from "./plan-evidence.ts";
import { identity, outsidePlan, unboundCap, unboundRound } from "./plan-identity.ts";
import { requireExactPlan } from "./plan-ref.ts";
import { normalizeCanonicalTarget } from "./preflight-args.ts";

export type PlanContext = {
  git: Git;
  aliases: Aliases;
  repoDir: string;
  ledger: string;
  catalog: string;
  links: unknown;
  /** Keep the evidence of every plan, and the rounds without a range, for `projectPlan`. */
  fresh?: boolean;
  /** Implementations of the requested PR that `index` cannot read from local rows. */
  ownWork?: readonly Range[];
  /** Collects the plan that matches, or every reviewed plan at any base when several do. */
  plans?: Local[];
  /** The arguments to repeat and the item, as the request names them; `live` with a forge read. */
  request?: { given: LandArgs; raw: string; live: boolean };
  /** Accept any non-empty `ref_identity.namespace` on local rows, matching Python's plan index. */
  anyNamespace?: boolean;
};
type Request = { project: string; base: string; head: string };
export type Range = Request & { position: number };
export type Local = Range & { label: string };
type Scope = Local & { tip: string };

function sha(value: unknown) {
  const text = typeof value === "string" ? pyStrip(value).toLowerCase() : "";
  if (!isCommitSha(text)) throw new Defer("plan transfer ledger range");
  return text;
}

const text = (a: LandArgs, key: string) => optStr(a, key) ?? "";
const projectOf = (repo: string | null, ctx: PlanContext) => aliasRepo(repo, ctx.aliases) ?? "";
const ownWork = (ctx: PlanContext): Range[] => [...(ctx.ownWork ?? [])];
const canonicalLinks = (links: unknown): links is unknown[] =>
  Array.isArray(links) && links.every((link) => normalizeCanonicalTarget(link) !== null);

function index(entries: readonly Entry[], target: string, ctx: PlanContext) {
  let extended = false;
  const implementations: Local[] = [];
  const reviews: Local[] = [];
  const boundaries = ownWork(ctx);
  for (const [position, row] of entries) {
    const event = row.get("event");
    if (event === "identity-correction") throw new Defer("plan transfer correction");
    if (outsidePlan(row, target)) continue;
    const id = identity(row, target, ctx.anyNamespace);
    if (unboundCap(row) && id.kind === "local") continue;
    const extra = evidenceEvent(event) || (ctx.fresh === true && unboundRound(row));
    if (extra && id.kind !== "unknown") {
      extended = true;
      continue;
    }
    if (event !== "implementation" && event !== "review-round")
      throw new Defer("plan transfer ledger history");
    const raw = row.get("repo");
    if (typeof raw !== "string" || !validRepoName(raw)) throw new Defer("plan project");
    const project = aliasRepo(raw, ctx.aliases);
    if (project === null || !validRepoName(project)) throw new Defer("plan project");
    const range = { project, position, base: sha(row.get("base")), head: sha(row.get("head")) };
    switch (id.kind) {
      case "unknown":
        throw new Defer("plan transfer ledger identity");
      case "forge":
        if (event === "implementation") boundaries.push(range);
        break;
      case "local":
        if (range.base !== range.head)
          (event === "implementation" ? implementations : reviews).push({
            ...range,
            label: id.label,
          });
        break;
    }
  }
  return { implementations, reviews, boundaries, extended };
}

function ancestor(git: Git, older: string, newer: string, lenient = false) {
  if (older === newer) return true;
  const result = git(["merge-base", "--is-ancestor", older, newer]);
  if (!lenient && result.code !== 0 && result.code !== 1) throw new Defer("plan transfer lineage");
  return result.code === 0;
}

const same = (a: Local, b: Local) =>
  a.label === b.label && a.project === b.project && a.base === b.base;

/** Each plan that `match` accepts for its own last review. */
function reviewed(rows: ReturnType<typeof index>, git: Git, request?: PlanContext["request"]) {
  const ctx: Matcher = request === undefined ? { git } : { git, request };
  return rows.implementations.filter((plan) => {
    const head = rows.reviews.findLast((r) => r.position > plan.position && same(plan, r))?.head;
    const alone = { ...rows, implementations: [plan], boundaries: [] };
    return head !== undefined && match(alone, { ...plan, head }, ctx) !== undefined;
  });
}

type Matcher = Pick<PlanContext, "git" | "plans" | "request">;
function match(rows: ReturnType<typeof index>, request: Request, ctx: Matcher): Scope | undefined {
  const { git } = ctx;
  const lenient = ctx.request !== undefined;
  let found: Scope | undefined;
  for (const plan of rows.implementations) {
    if (plan.base !== request.base) continue;
    const chain = rows.reviews.filter((r) => r.position > plan.position && same(plan, r));
    if (!chain.length) continue;
    let cursor = plan.head;
    const valid = chain.every((r) => {
      const follows = ancestor(git, cursor, r.head, lenient);
      cursor = r.head;
      return follows;
    });
    if (!valid || !ancestor(git, cursor, request.head, lenient)) continue;
    if (
      rows.boundaries.some(
        (b) =>
          b.project === request.project &&
          (b.position < plan.position ||
            b.base !== plan.base ||
            !ancestor(git, plan.head, b.head, lenient)),
      )
    )
      continue;
    if (
      found &&
      (!same(found, plan) ||
        found.head === plan.head ||
        !ancestor(git, found.head, plan.head, lenient))
    ) {
      ctx.plans?.push(...reviewed(rows, git, ctx.request));
      return undefined;
    }
    found = { ...plan, tip: cursor };
  }
  if (found) ctx.plans?.push(found);
  return found;
}

function projection(
  entries: readonly Entry[],
  plan: Scope,
  target: string,
  ctx: PlanContext,
): PlanEvidence {
  const evidence = boundHistory(entries, plan, target, ctx.aliases);
  const { project, base, tip: head, label } = plan;
  return {
    ...evidence,
    replay: (next) => {
      const found = match(index(next, target, ctx), { project, base, head }, ctx);
      if (!found || found.label !== label || found.project !== project || found.tip !== head)
        throw new Defer("plan transfer changed scope");
      const fresh = projection(next, found, target, ctx);
      if (fresh.binding.digest !== evidence.binding.digest)
        throw new Defer("plan transfer replaced scope");
      return fresh;
    },
  };
}

function existingTransfer(
  entries: readonly Entry[],
  plan: Scope,
  target: string,
  ctx: PlanContext,
  extended: boolean,
): boolean {
  if (ctx.fresh === true) return false;
  const url = ctx.git(["remote", "get-url", "--", "origin"]).text.trim();
  if (extended || url !== `https://${target.split("#")[0]}.git`) return false;
  try {
    requireExactPlan(
      entries,
      { repo: plan.project, ref: target, aliases: ctx.aliases },
      plan.base,
      plan.tip,
      plan.label,
    );
    return true;
  } catch (err) {
    if (!(err instanceof Defer)) throw err;
    return false;
  }
}

export function planRefusal(
  a: LandArgs,
  repo: string | null,
  entries: readonly Entry[],
  ctx: PlanContext,
): string | null | PlanEvidence {
  const target = text(a, "target");
  const label = text(a, "plan_ref");
  const project = projectOf(repo, ctx);
  const [base, head] = [sha(a["base"]), sha(a["head"])];
  if (project === "" || base === head || !canonicalLinks(ctx.links))
    throw new Defer("plan transfer live proof");
  const rows = index(entries, target, ctx);
  const plan = match(rows, { project, base, head }, ctx);
  if (
    rows.extended &&
    (!plan || plan.project !== project || plan.tip !== head || plan.label !== label)
  )
    throw new Defer("plan transfer ledger history");
  if (!plan && !label) return null;
  if (!plan)
    return (
      "hold landing; --plan-ref " +
      shellQuote(label) +
      " is not the one plan reviewed for this range; find it with " +
      landCheckCommand(
        a,
        ["--plan"],
        "operation receipt write_receipt adapter forge_state target merge_method".split(" "),
      )
    );
  const { given, raw, live } = ctx.request ?? { given: a, raw: target, live: true };
  const prefix = `hold landing; local plan ${shellQuote(plan.label)} overlaps ${shellQuote(raw)}; run `;
  const retry = landCheckCommand(given, ["--plan-ref", plan.label], ["plan_ref"]);
  const own = live && plan.project === project;
  if (own && plan.tip === head) {
    if (plan.label === label) {
      if (!existingTransfer(entries, plan, target, ctx, rows.extended || ctx.links.length !== 0))
        return projection(entries, plan, target, ctx);
      return null;
    }
    return prefix + retry;
  }
  const cap = formatRefswHoldAction(a, plan.label, raw, base, head, ctx);
  return own ? cap + "; then run " + retry : cap;
}

function formatRefswHoldAction(
  a: LandArgs,
  planRef: string,
  newRef: string,
  base: string,
  head: string,
  ctx: PlanContext,
): string {
  const repoDir = optStr(a, "_identity_checkout") ?? ctx.repoDir;
  const ledger = optStr(a, "ledger") ?? ctx.ledger;
  const catalog = ctx.catalog;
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
