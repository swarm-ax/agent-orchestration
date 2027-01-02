// `evaluate_plan_refsw` of orch_gate_identity_plan_edges.py for a review: the local plan whose
// reviewed implementation covers the range a forge-shaped ref names, and the hold that says so.
import { dirname, join, resolve } from "node:path";

import { cleanRef } from "../../projection/clean-ref.ts";
import { complete, derive, type SourceRow } from "../shared/identity-sources.ts";
import * as h from "./node-round-helpers.ts";
import { expandUser } from "./report-text.ts";
import { catalogFile } from "./review-identity.ts";
import * as ad from "./round-adapters.ts";
import { canonProj, decodeRow } from "./round-scope.ts";

type Git = ReturnType<typeof ad.checkoutGit>;
type Args = Readonly<Record<string, unknown>>;
type Span = Readonly<{ position: number; base: string; head: string }>;
/** `exact`: the row states its base in the canonical spelling. */
type Scoped = Span & Readonly<{ project: string; localId: string; exact: boolean }>;
type Boundary = Span & Readonly<{ source: SourceRow }>;
export type PlanRows = {
  readonly visit: (row: ad.PyObject) => void;
  readonly works: Scoped[];
  readonly reviews: Scoped[];
  readonly boundaries: Boundary[];
};
type Plan = Scoped & Readonly<{ tip: string }>;
/** The one plan, or `undefined` when several match and none can be named. */
export type Overlap = { readonly plan: Plan | undefined; readonly base: string; head: string };

const SHA = ad.pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
const SHORT = ad.pythonRegex(String.raw`^(?:pr[-_ #]+|#)?[0-9]+\Z`, "i");
const FORGE = ["web", "hash", "short", "pr", "flattened", "transport", "candidate"];

export function planSha(value: unknown): string | undefined {
  const text = typeof value === "string" ? ad.strip(value).toLowerCase() : "";
  return SHA.test(text) ? text : undefined;
}

/** `build_scope_entry`: a clean legacy label is read as the local identity it would have now. */
function sourceOf(row: ad.PyObject): SourceRow {
  const [ref, repo] = [row.get("ref"), row.get("repo")];
  let read = row;
  if (
    !row.has("ref_identity") &&
    typeof ref === "string" &&
    Array.from(ref).length < 64 &&
    cleanRef(ref) === ref &&
    decodeRow(row)?.[0] === "legacy"
  ) {
    const fields: [string, ad.PyJson][] = [
      ["version", 1],
      ["kind", "local"],
      ["namespace", repo ?? null],
      ["local_id", ref],
    ];
    read = new Map(row).set("ref_identity", new Map(fields));
  }
  return derive(read, () => decodeRow(read));
}

/** Collects the rows a plan is proven from. */
export function planRows(aliases: ad.Aliases): PlanRows {
  const out: PlanRows = { visit, works: [], reviews: [], boundaries: [] };
  let position = 0;
  function visit(row: ad.PyObject) {
    position++;
    const event = row.get("event");
    if (event !== "implementation" && event !== "review-round") return;
    const [base, head] = [planSha(row.get("base")), planSha(row.get("head"))];
    if (base === undefined || head === undefined) return;
    const source = sourceOf(row);
    const { kind, item, project } = source.derivation;
    const local = kind.ok && kind.value === "local" && complete(source.derivation);
    const owner = project.ok ? canonProj(project.value, aliases) : undefined;
    if (local && item.ok && owner !== undefined) {
      if (base === head) return;
      const list = event === "implementation" ? out.works : out.reviews;
      const exact = row.get("base") === base;
      list.push({ position, base, head, project: owner, localId: item.value, exact });
    } else if (event === "implementation") out.boundaries.push({ position, base, head, source });
  }
  return out;
}

/** The reviews recorded after `work` on its own plan and base. */
const chainOf = (rows: PlanRows, work: Scoped) =>
  rows.reviews.filter(
    (r) =>
      r.position > work.position &&
      r.base === work.base &&
      r.project === work.project &&
      r.localId === work.localId,
  );
export const reviewedPlans = (rows: PlanRows): readonly Scoped[] =>
  rows.reviews.length === 0 ? [] : rows.works.filter((work) => chainOf(rows, work).length > 0);

/** `_plan_is_forge_shaped`: read from the whole derivation, as `./7` spells a local path and names item 7. */
export function forgeShaped({ derivation: d }: SourceRow): boolean {
  if (d.kind.ok && d.kind.value === "local") return false;
  if (d.authority.ok || d.route.ok) return true;
  return d.witnesses.some((each) => FORGE.some((tag) => each.source.shape.endsWith("." + tag)));
}

const PORT = ad.pythonRegex(String.raw`:443\Z`);
/** `_plan_proven_forge_coords`: only a fetch remote or the live forge proves a repository. */
function proven({ derivation: d }: SourceRow): readonly string[] | undefined {
  if (!d.authority.ok || !d.path.ok || !d.item.ok) return undefined;
  if (![d.authority, d.path].every((f) => ["fetch", "live"].includes(f.source.shape)))
    return undefined;
  const host = d.authority.value.toLowerCase().replace(PORT, "");
  const path = host === "github.com" ? d.path.value.toLowerCase() : d.path.value;
  return [host, path, d.item.value];
}

const isIssue = ({ derivation: d }: SourceRow) =>
  (d.route.ok && d.route.value.toLowerCase() === "issues") ||
  (d.kind.ok && d.kind.value === "issue");
const spellings = (row: SourceRow) =>
  row.keys.filter((key) => key.startsWith("spelling:") && !SHORT.test(key.slice(9)));

/** `_plan_same_forge_request`. */
export function sameRequest(request: SourceRow, entry: SourceRow, aliases: ad.Aliases): boolean {
  const [r, e] = [request.derivation, entry.derivation];
  if (!r.project.ok || !e.project.ok) return false;
  if (canonProj(r.project.value, aliases) !== canonProj(e.project.value, aliases)) return false;
  const [mine, theirs] = [proven(request), proven(entry)];
  if (mine !== undefined && theirs !== undefined) {
    if (mine.some((part, at) => part !== theirs[at])) return false;
    return mine[0] === "github.com" || (!isIssue(request) && !isIssue(entry));
  }
  if (mine !== undefined || theirs !== undefined) return false;
  if (!r.item.ok || !e.item.ok || r.item.value !== e.item.value) return false;
  const known = spellings(entry);
  return spellings(request).some((key) => known.includes(key));
}

/** Ref listings that split here as Python's `splitlines` and `split` do. */
const REF_LINES = ad.pythonRegex(String.raw`^[\n -~]*\Z`);
/** The base and head a rangeless call is judged on: the one remote HEAD, and the checkout's. */
function checkoutRange(git: Git): readonly [string | undefined, string | undefined] {
  const refs = git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"]);
  if (!REF_LINES.test(refs.text)) h.defer("unported review history");
  const tips = new Set<string>();
  for (const line of refs.text.split("\n")) {
    const [name = "", oid = ""] = line.split(" ");
    if (name.endsWith("/HEAD")) tips.add(oid);
  }
  if (refs.code !== 0 || tips.size !== 1) return [undefined, undefined];
  return [planSha([...tips][0]), ad.reviewCommit(git, "HEAD")];
}

/** The range `evaluate_plan_refsw` judges, `undefined` where one end is missing or no commit id. */
export function planRange(a: Args, git: Git): readonly [string, string] | undefined {
  const given = typeof a.base === "string" || typeof a.head === "string";
  const [base, head] = given ? [planSha(a.base), planSha(a.head)] : checkoutRange(git);
  return base === undefined || head === undefined || base === head ? undefined : [base, head];
}

/** Dispatch can rule out a plan without proving the request identity. In that case
 * assume a forge request and never discount a plan for an independent boundary. */
export function planOverlap(
  rows: PlanRows,
  request: SourceRow | undefined,
  a: Args,
  aliases: ad.Aliases,
  git: Git,
): Overlap | undefined {
  if (
    rows.works.length === 0 ||
    rows.reviews.length === 0 ||
    (request !== undefined && !forgeShaped(request))
  )
    return undefined;
  const range = planRange(a, git);
  if (range === undefined) return undefined;
  const [base, head] = range;
  const holds = (older: string, newer: string) =>
    older === newer || git(["merge-base", "--is-ancestor", older, newer]).code === 0;
  const independent = (plan: Plan) =>
    request !== undefined &&
    rows.boundaries.some(
      (own) =>
        sameRequest(request, own.source, aliases) &&
        (own.position < plan.position || own.base !== plan.base || !holds(plan.head, own.head)),
    );
  const matches: Plan[] = [];
  for (const work of rows.works) {
    if (work.base !== base) continue;
    const chain = chainOf(rows, work);
    let tip = work.head;
    const linear = chain.every((r) => holds(tip, r.head) && ((tip = r.head), true));
    if (chain.length === 0 || !linear || !holds(tip, head)) continue;
    const plan = { ...work, tip };
    if (!independent(plan)) matches.push(plan);
  }
  const last = matches.at(-1);
  if (last === undefined) return undefined;
  // Later scopes of one plan replace the earlier ones only when each extends the one before.
  const extended = matches.every((plan, at) => {
    const prior = matches[at - 1];
    if (plan.project !== last.project || plan.localId !== last.localId) return false;
    return prior === undefined || (prior.head !== plan.head && holds(prior.head, plan.head));
  });
  // Python finds several plans by normalized base, and holds only on their rows that state it exactly.
  const held = (plan: Plan) => plan.exact || chainOf(rows, plan).some((r) => r.exact);
  if (!extended && !matches.some(held)) h.defer("unported review history");
  return { plan: extended ? last : undefined, base, head };
}

type HoldAt = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly assets: string;
  /** `Repo-name` of the checkout's policy. */
  readonly declared: string | undefined;
  /** `--repo-dir` as typed. */
  readonly repoDir: unknown;
  readonly aliases: ad.Aliases;
};
export type PlanHold = { readonly data: readonly string[]; readonly action: string };

/** `format_refsw_hold_action`, or `format_label_conflict_hold` when no single plan can be named. */
export function planHold(found: Overlap | { plan: undefined }, a: Args, at: HoldAt): PlanHold {
  const { plan } = found;
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
  const ref = ad.shellQuote(text(a.ref) ?? "");
  const ledger = text(a.ledger) ?? join(dirname(resolve(at.cwd, at.assets)), "ledger.jsonl");
  const catalog =
    text(a.catalog) ?? `${dirname(catalogFile(undefined, at.env))}/scripts/../catalog.yaml`;
  const files = `--ledger ${ad.shellQuote(ledger)} --catalog ${ad.shellQuote(catalog)}`;
  const typed = text(at.repoDir) ?? ".";
  const cap = (dir: string, target: string) =>
    `run orch.py review-round --cap --repo-dir ${ad.shellQuote(dir)} --repo-name "$CANONICAL_PROJECT" --ref ${target}`;
  if (plan !== undefined) {
    const { base, head } = found;
    const label = ad.shellQuote(plan.localId);
    const command = `${cap(expandUser(typed, at.env.HOME), label)} --base ${base} --head ${head} ${files}`;
    return { data: [], action: `hold review; local plan ${label} overlaps ${ref}; ${command}` };
  }
  const data: string[] = [];
  if (at.declared !== undefined && ad.strip(at.declared) !== "") {
    const key = ad.repoKey(at.declared);
    const own = at.aliases.get(key) ?? key;
    const names = new Set([own]);
    for (const name of at.aliases.keys()) if (at.aliases.get(name) === own) names.add(name);
    const sorted = [...names].sort(ad.compareCodePoints);
    data.push("verified projects: " + sorted.map(ad.shellQuote).join(", "));
  }
  return {
    data,
    action: `hold review; name the canonical project and ${cap(typed, ref)} ${files}`,
  };
}
