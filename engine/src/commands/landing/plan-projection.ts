// What a plan landing decides on once its review ledger has changed: a pure reading of the new rows.
// Only the protected receipt publication may turn these inputs into an approval.
import { cleanRef } from "../../projection/clean-ref.ts";
import type { Catalog } from "../../reviewer-selection/entry.ts";
import {
  disqualifiedRuns,
  truthy,
  type Entry,
  type ReviewOptions,
  type Row,
} from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import type { LandArgs } from "./command.ts";
import { classifyRows } from "./delta-ranges-evidence.ts";
import type { PlanEvidence } from "./plan-evidence.ts";
import { planRefusal, type PlanContext } from "./plan-overlap.ts";
import type { LandingPolicy } from "./policy.ts";
import { landingRows, reviewDecisions } from "./review-rows-gate.ts";

type Numbered = readonly (readonly [number, Row])[];
/** The rounds of the landing range, numbered from one, and the open findings of contained ranges. */
type Matched = Readonly<{ reviews: Numbered; inheritedFindings: readonly Row[] }>;
type Context = Omit<PlanContext, "fresh"> & {
  readonly policy: LandingPolicy;
  readonly loadCatalog: () => Catalog;
  /** The range matcher of the landing (`fullRanges`). Its holds propagate unchanged. */
  readonly matchRange: (rows: readonly Row[]) => Matched;
};
type Refused = Readonly<{ kind: "refused"; action: string }>;
type Inputs = Readonly<{
  kind: "inputs";
  binding: PlanEvidence["binding"];
  cap: PlanEvidence["cap"];
  authors: ReturnType<PlanEvidence["readAuthors"]>;
  /** The latest round has no range, so the reviews before it prove nothing about this one. */
  unbound: boolean;
  findings: readonly Row[];
  /** Passing rounds run by an author of the change, then those by someone else. */
  disqualified: readonly Row[];
  independent: readonly Row[];
}>;

function planRows(entries: readonly Entry[], label: string, policy: LandingPolicy): Row[] {
  const { names, trustedNames, signal, required } = policy;
  const untrusted = [...names].some((name) => !trustedNames.has(name));
  if (untrusted || names.size !== trustedNames.size || signal !== "none" || required)
    throw new Defer("plan transfer policy");
  const options = policy.options as unknown as ReviewOptions;
  const mode = { validate: false, legacy: false, holdOnly: false };
  // Rows carry the label's ledger key: `plan/x` is stored under `plan-x`.
  const planRef = cleanRef(label) ?? label;
  return landingRows({ ...policy, ...mode, options, legacyItem: null, entries, planRef });
}

/** Matches the rounds that have a range, and keeps the number each one has among all of them. */
export function matchBound<M extends Matched>(
  rows: readonly Row[],
  match: (bound: readonly Row[]) => M,
): { readonly found: M; readonly reviews: Numbered; readonly unbound: boolean } {
  const bound: (readonly [number, Row])[] = [];
  let unbound = 0;
  for (const [i, row] of rows.entries())
    if (truthy(row.base)) bound.push([i + 1, row]);
    else unbound = i + 1;
  const found = match(bound.map(([, row]) => row));
  const reviews = found.reviews.map(([n, row]) => [bound[n - 1]?.[0] ?? n, row] as const);
  return { found, reviews, unbound: unbound > (reviews.at(-1)?.[0] ?? 0) };
}

/** Throws `Defer` on evidence it does not model; a caller must treat that as "cannot decide". */
export function projectPlan(
  a: LandArgs,
  repo: string | null,
  entries: readonly Entry[],
  ctx: Context,
): Refused | Inputs {
  const { policy, git } = ctx;
  const plan = planRefusal(a, repo, entries, { ...ctx, fresh: true });
  if (typeof plan === "string") return { kind: "refused", action: plan };
  if (plan === null) throw new Defer("plan transfer evidence");
  const { binding, cap } = plan;
  const authors = plan.readAuthors(policy);
  const rows = planRows(entries, binding.label, policy);
  const options = policy.options as unknown as ReviewOptions;
  const runs = new Set([...authors.runs, ...disqualifiedRuns(rows, ctx.loadCatalog)]);
  const { found, reviews, unbound } = matchBound(
    classifyRows(git, rows, options, runs),
    ctx.matchRange,
  );
  const { accepted, blocked } = reviewDecisions(reviews, options);
  const independent = accepted.map(([, row]) => row);
  const passing = reviews.map(([, row]) => row).filter((row) => !blocked.includes(row));
  return {
    kind: "inputs",
    binding,
    cap,
    authors,
    unbound,
    findings: [...blocked, ...found.inheritedFindings],
    disqualified: passing.filter((row) => !independent.includes(row)),
    independent,
  };
}
