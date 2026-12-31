// Read-only plan projection at identity admission, before queue detection and reviews.
import { shellQuote, pyStrip } from "../../commands-dispatch/pycompat.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import type { Entry } from "../review/ledger-read.ts";
import { isCommitSha, isTelemetry, type Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { landCheckCommand, optStr, type LandArgs } from "./command.ts";
import { isPrintableText } from "./forge/forge-text.ts";
import { aliasRepo, validRepoName, type Aliases } from "./identity.ts";
import { discover } from "./ledger-witnesses.ts";
import { normalizeCanonicalTarget } from "./preflight-args.ts";

type Identity = { kind: "local"; label: string } | { kind: "forge" } | { kind: "unknown" };
type Context = {
  git: Git;
  aliases: Aliases;
  repoDir: string;
  ledger: string;
  catalog: string;
  links: unknown;
};
type Request = { project: string; base: string; head: string };
type Range = Request & { position: number };
type Local = Range & { label: string };
type Scope = Local & { tip: string };

function forgeProof(id: ReadonlyMap<string, unknown>, target: string): boolean {
  const proof = id.get("proof");
  const [repo, item] = target.split("#");
  return (
    id.size === 6 &&
    repo?.startsWith("github.com/") === true &&
    id.get("authority") === "github.com" &&
    id.get("repo_path") === repo.slice("github.com/".length) &&
    id.get("item_id") === item &&
    proof instanceof Map &&
    proof.size === 1 &&
    proof.get("fetch") === repo
  );
}

function identity(row: Entry[1], target: string): Identity {
  const ref = row.get("ref");
  const id = row.get("ref_identity");
  const unknown: Identity = { kind: "unknown" };
  if (typeof ref !== "string" || ref.length >= 64) return unknown;
  if (id !== undefined && (!(id instanceof Map) || id.get("version") !== 1)) return unknown;
  if (id instanceof Map && id.get("kind") === "pr")
    return ref === target && forgeProof(id, target) ? { kind: "forge" } : unknown;
  const label: unknown = id instanceof Map ? id.get("local_id") : ref;
  if (
    id instanceof Map &&
    (id.size !== 4 || id.get("kind") !== "local" || id.get("namespace") !== row.get("repo"))
  )
    return unknown;
  return localLabel(label, ref) ? { kind: "local", label } : unknown;
}

function localLabel(label: unknown, ref: string): label is string {
  if (
    typeof label !== "string" ||
    !isPrintableText(label) ||
    !label ||
    pyStrip(label) !== label ||
    cleanRef(label) !== ref
  )
    return false;
  const observed = discover(label, {});
  return (
    observed.shape === "local" && observed.items.has(label) && discover(ref, {}).shape === "local"
  );
}

function sha(value: unknown) {
  const text = typeof value === "string" ? pyStrip(value).toLowerCase() : "";
  if (!isCommitSha(text)) throw new Defer("plan transfer ledger range");
  return text;
}

function index(entries: readonly Entry[], target: string, aliases: Aliases) {
  const implementations: Local[] = [];
  const reviews: Local[] = [];
  const boundaries: Range[] = [];
  for (const [position, row] of entries) {
    const event = row.get("event");
    if (event === "identity-correction") throw new Defer("plan transfer correction");
    if (
      isTelemetry(event) ||
      row.get("component") === "skill:agent-orchestration" ||
      event === "friction"
    )
      continue;
    if (event !== "implementation" && event !== "review-round")
      throw new Defer("plan transfer ledger history");
    const raw = row.get("repo");
    if (typeof raw !== "string" || !validRepoName(raw)) throw new Defer("plan project");
    const project = aliasRepo(raw, aliases);
    if (project === null || !validRepoName(project)) throw new Defer("plan project");
    const range = { project, position, base: sha(row.get("base")), head: sha(row.get("head")) };
    const id = identity(row, target);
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
  return { implementations, reviews, boundaries };
}

function ancestor(git: Git, older: string, newer: string) {
  if (older === newer) return true;
  const result = git(["merge-base", "--is-ancestor", older, newer]);
  if (result.code !== 0 && result.code !== 1) throw new Defer("plan transfer lineage");
  return result.code === 0;
}

const same = (a: Local, b: Local) =>
  a.label === b.label && a.project === b.project && a.base === b.base;

function match(rows: ReturnType<typeof index>, request: Request, git: Git): Scope | undefined {
  let found: Scope | undefined;
  for (const plan of rows.implementations) {
    if (plan.base !== request.base) continue;
    const chain = rows.reviews.filter((r) => r.position > plan.position && same(plan, r));
    if (!chain.length) continue;
    let cursor = plan.head;
    const valid = chain.every((r) => {
      const follows = ancestor(git, cursor, r.head);
      cursor = r.head;
      return follows;
    });
    if (!valid || !ancestor(git, cursor, request.head)) continue;
    if (
      rows.boundaries.some(
        (b) =>
          b.project === request.project &&
          (b.position < plan.position || b.base !== plan.base || !ancestor(git, plan.head, b.head)),
      )
    )
      continue;
    if (
      found &&
      (!same(found, plan) || found.head === plan.head || !ancestor(git, found.head, plan.head))
    )
      return undefined;
    found = { ...plan, tip: cursor };
  }
  return found;
}

export function planRefusal(
  a: LandArgs,
  repo: string | null,
  entries: readonly Entry[],
  ctx: Context,
): string {
  const target = optStr(a, "target") ?? "";
  const label = optStr(a, "plan_ref") ?? "";
  const project = aliasRepo(repo, ctx.aliases);
  const [base, head] = [sha(a["base"]), sha(a["head"])];
  if (
    project === null ||
    project === "" ||
    base === head ||
    !Array.isArray(ctx.links) ||
    ctx.links.some((link) => normalizeCanonicalTarget(link) === null)
  )
    throw new Defer("plan transfer live proof");
  const plan = match(index(entries, target, ctx.aliases), { project, base, head }, ctx.git);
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
  const prefix = `hold landing; local plan ${shellQuote(plan.label)} overlaps ${shellQuote(target)}; run `;
  const retry = landCheckCommand(a, ["--plan-ref", plan.label], ["plan_ref"]);
  if (plan.project === project && plan.tip === head) {
    if (plan.label === label) throw new Defer("plan transfer requires bound reviews");
    return prefix + retry;
  }
  const cap = formatRefswHoldAction(a, plan.label, target, base, head, ctx);
  return plan.project === project ? cap + "; then run " + retry : cap;
}

function formatRefswHoldAction(
  a: LandArgs,
  planRef: string,
  newRef: string,
  base: string,
  head: string,
  ctx: Context,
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
