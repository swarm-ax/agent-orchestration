// The independence a certification judges a ref's rounds under (A1b, Part of #617), the production
// reader of `CertifyPorts.independence` for the bridge and the TypeScript round alike. It fails
// closed: its runs that resolve and cover nothing are a superset of what land-check unions, and no
// review verifies an earlier round's unexecuted items, since `check_landing`'s qualifier needs the
// implementation receipts of each range. Where it cannot read the ledger, or a catalog land-check
// would read (a1b-r2 F4), it throws, so the round certifies nothing.
import { family, loadTextCatalog } from "../../reviewer-selection/entry.ts";
import type { Catalog } from "../../reviewer-selection/entry.ts";
import { reviewEntries } from "./ledger-read.ts";
import { authorKeys } from "./lineage-round.ts";
import type { CertifyInput } from "./lineage-round.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { runKey } from "./resolutions.ts";
import type { Independence } from "./resolutions.ts";
import { catalogFile } from "./review-identity.ts";
import { freshContextEligible, modelId, resolveReviewModel, sameModel } from "./review-models.ts";

/** Where the reader finds the author runs and the models. */
export interface IndependenceSources {
  /** The review ledger the rounds were recorded in. */
  readonly ledger: string;
  /** `--catalog`; the bundled catalog when absent. */
  readonly catalog?: string;
  /** The assets path: the local catalog sits next to it. */
  readonly assets: string;
}

/** The author runs anywhere in the ledger: a superset of `_review_author_runs`'s. */
export function ledgerAuthors(ledger: string): Set<string> {
  const read = { events: ["self-review", "complete", "select"], strict: false, validate: true };
  const authors = new Set<string>();
  for (const [, raw] of reviewEntries(ledger, read))
    for (const key of authorKeys(raw)) authors.add(key);
  return authors;
}

/** Whether land-check counts the round's reviewer for its implementer. */
function counted(row: Row, catalog: () => Catalog): boolean {
  const models = catalog();
  const author = resolveReviewModel(models, row.implementer, true);
  const reviewer = resolveReviewModel(models, row.model, true);
  if (author === undefined || reviewer === undefined) return false;
  if (!freshContextEligible(author, reviewer)) return false;
  if (sameModel(author, reviewer) && row.model !== modelId(reviewer)) return false;
  return family(author) !== family(reviewer) || row.relation === "same-family";
}

/**
 * `disqualified_runs(rows, catalog)` (orch_review_policy): the run IDs of the rounds that name an
 * implementer and a model that land-check does not count, through an alias or an undeclared
 * fallback. The catalog is read when a round names both.
 */
export function disqualifiedRuns(rows: readonly Row[], catalog: () => Catalog): string[] {
  return rows.flatMap((row) => {
    if (typeof row.implementer !== "string" || typeof row.model !== "string") return [];
    return counted(row, catalog) || typeof row.run_id !== "string" ? [] : [row.run_id];
  });
}

const resolves = (row: Row): boolean => Array.isArray(row.resolves) && row.resolves.length > 0;

/**
 * A superset of the other reviews land-check reads the catalog for, which holds when it cannot read
 * it: range-diff evidence (`_checked_range_diffs`), unexecuted items (`check_landing`) and a
 * --resolves (the fix qualifier). `disqualifiedRuns` reads it for an identity.
 */
const readsCatalog = (row: Row): boolean =>
  ["scope", "old_base", "old_head", "unexecuted"].some((key) => Object.hasOwn(row, key)) ||
  truthy(row.resolves);

/** `disqualified_runs` under the catalog; it throws when a review needs a catalog it cannot read. */
function uncountedRuns(rows: readonly Row[], sources: IndependenceSources): unknown[] {
  let models: Catalog | undefined;
  const catalog = () => (models ??= loadTextCatalog(catalogFile(sources.catalog), sources.assets));
  if (rows.some(readsCatalog)) catalog();
  return disqualifiedRuns(rows, catalog);
}

/**
 * The runs of `input`'s ref that resolve nothing: the ledger's author runs, the disqualified
 * rounds, and each review of another range than the recorded round's that lists --resolves, since
 * only git tells whether land-check takes it for that range. No review verifies unexecuted items.
 * It throws when the ledger cannot be read, nor a catalog the ref's reviews need, or such a review
 * has no run key.
 */
export function independenceReader(
  sources: IndependenceSources,
): (input: CertifyInput) => Independence {
  return (input) => {
    const rows = input.rows.map(([, row]) => row);
    const { base, head } = input.row;
    const elsewhere = rows.filter(
      (row) => resolves(row) && (row.base !== base || row.head !== head),
    );
    if (elsewhere.some((row) => runKey(row.run_id) === undefined))
      throw new Error("a review of another range resolves without a run ID");
    const authors = ledgerAuthors(sources.ledger);
    for (const run of [...uncountedRuns(rows, sources), ...elsewhere.map((row) => row.run_id)]) {
      const key = runKey(run);
      if (key !== undefined) authors.add(key);
    }
    return { authors, verifies: () => false };
  };
}
