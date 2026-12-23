// The review that qualifies an author's work for landing: `_qualifying_review` (orch_landing_check),
// with the receipt models it reads (`receipt_model`, `receipt_author_model` and
// `_is_ambiguous_fallback` in orch_review_models). Text outside ASCII defers where Python's Unicode
// tables would decide; a range Python could not hash defers too.
import {
  family,
  implementerSpellings,
  resolveImplementer,
  resolver,
} from "../../reviewer-selection/entry.ts";
import type { Catalog, CatalogModel } from "../../reviewer-selection/entry.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { reviewRelation } from "./report-lines.ts";
import { Defer, isAscii } from "./report-text.ts";
import { REVIEW_RESULTS } from "./report.ts";
import { reviewRowShape, runKey } from "./resolutions.ts";
import { parsePme, POOL_ID, reviewReport } from "./review-identity.ts";
import {
  freshContextEligible,
  normAmbiguous,
  resolveReviewModel,
  sameModel,
} from "./review-models.ts";
import { reviewPointer } from "./reviewed-range.ts";
import { pyEquals } from "./values.ts";

/** `_is_ambiguous_fallback(catalog, name)`: a spelling of `name` that two models share. */
function ambiguousFallback(catalog: Catalog, name: string): boolean {
  const resolve = resolver(catalog);
  for (const spelling of implementerSpellings(name)) {
    if (normAmbiguous(catalog, spelling)) return true;
    const [model, ambiguous] = resolve(spelling, false, false);
    if (model !== undefined || ambiguous) return ambiguous;
  }
  return false;
}

/** `receipt_author_model(catalog, name)`: the review model, else the implementer `name` names. */
export function receiptAuthorModel(catalog: Catalog, name: unknown): CatalogModel | undefined {
  const model = resolveReviewModel(catalog, name, true);
  if (model !== undefined || typeof name !== "string" || ambiguousFallback(catalog, name))
    return model;
  return resolveImplementer(catalog, name);
}

/** `receipt_model(catalog, row)`: the row's model when its family, provider and effort agree. */
export function receiptModel(catalog: Catalog, row: Row): CatalogModel | undefined {
  const name = row.model;
  const model =
    row.event === "implementation"
      ? receiptAuthorModel(catalog, name)
      : resolveReviewModel(catalog, name, true);
  const named = family(model);
  if (model === undefined || named === undefined || named !== row.family) return undefined;
  const { provider, effort } = row;
  if (typeof provider !== "string" || !POOL_ID.test(provider) || typeof effort !== "string")
    return undefined;
  return parsePme(`${provider}:${String(name)}@${effort}`) === undefined ? undefined : model;
}

/** A reviewed `(base, head)` as a set member; a range Python could not hash defers. */
function rangeKey(base: unknown, head: unknown): string {
  const plain = (value: unknown) =>
    value === undefined || value === null || typeof value === "string";
  if (!plain(base) || !plain(head)) throw new Defer("a reviewed range that is not text");
  return JSON.stringify([base ?? null, head ?? null]);
}

const ascii = (value: unknown): unknown => {
  if (typeof value === "string" && !isAscii(value))
    throw new Defer("a review pointer outside ASCII needs Python's \\s");
  return value;
};

/** The evidence a row points at: pointers that are labels or links, or a report link. */
function evidenced(row: Row): boolean {
  const pointers = row.evidence;
  if (!Array.isArray(pointers) || !pointers.every((pointer) => reviewPointer(ascii(pointer))))
    return false;
  if (row.report !== undefined && row.report !== null && !reviewReport(ascii(row.report)))
    return false;
  return pointers.length > 0 || truthy(row.report);
}

/** `_qualifying_review`'s options. Rows in `verifiedFixes` are the identities Python's `id()` names. */
export interface Qualifying {
  readonly sameFamilyRange?: readonly [unknown, unknown] | undefined;
  readonly verifiedTransitions?: boolean;
  readonly verifiedFixes?: ReadonlySet<Row>;
}

/** Who reviewed: a run, a fresh context, the reviewer's own id, and the relation to the author. */
function reviewerAllowed(
  row: Row,
  reviewer: CatalogModel | undefined,
  author: CatalogModel,
  authorFamily: string | undefined,
  sameFamilyRange: Qualifying["sameFamilyRange"],
): reviewer is CatalogModel {
  if (Object.hasOwn(row, "unexecuted") || reviewer === undefined) return false;
  if (!freshContextEligible(author, reviewer)) return false;
  if (sameModel(author, reviewer) && !pyEquals(row.model, reviewer.get("id"))) return false;
  const named = family(reviewer);
  const same = named === authorFamily;
  if (same && (row.relation !== "same-family" || sameFamilyRange === undefined)) return false;
  if (same && row.role !== "reviewer") return false;
  const { relation } = row;
  if (relation === undefined || relation === null) return true;
  return relation === reviewRelation(authorFamily ?? null, named ?? null);
}

/** The row itself: the author it names, a clean tree, a run, its evidence, its shape and its base. */
function rowAllowed(row: Row, author: CatalogModel, authorFamily: string | undefined): boolean {
  if (!pyEquals(row.author_family ?? null, authorFamily ?? null)) return false;
  if (!pyEquals(row.implementer ?? null, author.get("id")) || row.dirty !== false) return false;
  if (runKey(row.run_id) === undefined || !evidenced(row)) return false;
  return reviewRowShape(row) && truthy(row.base);
}

/** A delta review needs its base range reviewed first, a verified fix, or a verified range diff. */
function deltaAllowed(row: Row, reviewed: ReadonlySet<string>, options: Required<Qualifying>) {
  const delta = row.delta_from;
  if (delta === undefined || delta === null) return true;
  if (options.verifiedTransitions && row.scope === "range-diff") return true;
  if (pyEquals(delta, row.head)) return false;
  return options.verifiedFixes.has(row) || reviewed.has(rangeKey(row.base, delta));
}

/** `_qualifying_review(rows, ready, catalog, author, author_family, ...)`: the last ready review. */
export function qualifyingReview(
  rows: readonly Row[],
  ready: readonly Row[],
  catalog: Catalog,
  author: Row,
  authorFamily: string | undefined,
  { sameFamilyRange, verifiedTransitions = false, verifiedFixes = new Set() }: Qualifying = {},
): Row | undefined {
  const authorModel = receiptAuthorModel(catalog, author.model);
  if (authorModel === undefined) return undefined;
  const options = { sameFamilyRange, verifiedTransitions, verifiedFixes };
  const reviewed = new Set<string>();
  let selected: Row | undefined;
  for (const row of rows) {
    if (verifiedTransitions && row.scope === "merge-resolution" && row.result === "clean")
      reviewed.add(rangeKey(row.base, row.head));
    const reviewer = receiptModel(catalog, row);
    if (!reviewerAllowed(row, reviewer, authorModel, authorFamily, sameFamilyRange)) continue;
    if (!rowAllowed(row, authorModel, authorFamily) || !deltaAllowed(row, reviewed, options))
      continue;
    if (REVIEW_RESULTS.some((result) => result === row.result))
      reviewed.add(rangeKey(row.base, row.head));
    const same = family(reviewer) === authorFamily;
    const [base, head] = sameFamilyRange ?? [];
    if (ready.includes(row) && (!same || (pyEquals(row.base, base) && pyEquals(row.head, head))))
      selected = row;
  }
  return selected;
}
