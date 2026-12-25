// B7a P6a: `_landing_rows`, `_review_decisions`, and `ready_reviews` / `_budget_ready`.
import { cleanRef } from "../../projection/clean-ref.ts";
import type { Entry } from "../review/ledger-read.ts";
import { historical, roundEvidence, type Positioned } from "../review/moved.ts";
import { reviewOutcome, type ReviewOptions } from "../review/outcome.ts";
import { truthy, type Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import { reviewRowShape, runKey } from "../review/resolutions.ts";
import { reviewRow } from "../review/row-types.ts";
import { aliasRepo, type Aliases } from "./identity.ts";
import { LandingError } from "./stop.ts";

export interface LandingRowsInput {
  readonly entries: readonly Entry[];
  readonly ref: string;
  readonly names: ReadonlySet<string>;
  readonly trustedNames: ReadonlySet<string>;
  readonly aliases: Aliases;
  readonly options: ReviewOptions;
  readonly validate: boolean;
  readonly legacy: boolean;
  readonly holdOnly: boolean;
}

const hasRangeDiff = (r: Row): boolean =>
  Object.hasOwn(r, "scope") || Object.hasOwn(r, "old_base") || Object.hasOwn(r, "old_head");
function pyRefStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "None";
  throw new Defer("non-text review ref");
}
const matchesRow = (row: Row, names: ReadonlySet<string>, aliases: Aliases): boolean => {
  const name = aliasRepo(row.repo, aliases);
  return name !== null && names.has(name);
};
/** `_landing_rows` (orch_landing_check.py) over streamed review-round entries, without shadow router. */
export function landingRows(input: LandingRowsInput): Row[] {
  const matched: Positioned<readonly [number, unknown]>[] = [];
  for (const [pos, raw] of input.entries) {
    if (raw.get("event") !== "review-round") continue;
    const row = reviewRow(raw);
    const keep =
      !input.holdOnly ||
      matchesRow(row, input.trustedNames, input.aliases) ||
      Object.hasOwn(row, "unexecuted") ||
      !["clean", "nonblocking"].includes(
        reviewOutcome(row, input.options.max_rounds, input.options),
      );
    if (!keep) continue;
    const ref = input.legacy ? (typeof row.ref === "string" ? cleanRef(row.ref) : null) : row.ref;
    if (matchesRow(row, input.names, input.aliases) && ref === input.ref)
      matched.push([[pos, ref], row]);
  }
  const rounds = new Map<string, Row>();
  for (const [[pos, rowRef], row] of historical(matched, { evidence: roundEvidence })) {
    if (!hasRangeDiff(row) && input.validate && !reviewRowShape(row))
      throw new LandingError("repair the malformed review round in the review ledger");
    rounds.set(JSON.stringify([pyRefStr(rowRef), runKey(row.run_id) ?? pos]), row);
  }
  const rows = Array.from(rounds.values());
  if (rows.some((r) => Object.hasOwn(r, "_adjudications")))
    throw new LandingError(
      "remove injected dispositions from the raw review ledger and rerun land-check",
    );
  if (rows.some((r) => truthy(r.adjudication_ids)))
    throw new Defer("adjudicated rounds need the adjudication history");
  return rows;
}
/** `_review_decisions` (orch_review_range_evidence.py). */
export function reviewDecisions(
  reviews: readonly (readonly [number, Row])[],
  options: ReviewOptions,
): { readonly accepted: readonly (readonly [number, Row])[]; readonly blocked: readonly Row[] } {
  const accepted: (readonly [number, Row])[] = [];
  const blocked: Row[] = [];
  for (const [n, row] of reviews) {
    if (!["clean", "nonblocking"].includes(reviewOutcome(row, n, options))) blocked.push(row);
    else if (!truthy(row._implementer_run)) accepted.push([n, row]);
  }
  return { accepted, blocked };
}
/** `ready_reviews` + `_budget_ready` (orch_landing_check.py) without mutating the caller's rows. */
export function budgetReady(
  rows: readonly Row[],
  accepted: readonly (readonly [number, Row])[],
  limitRun: string | null,
  recovery: string | null,
): { readonly rows: Row[]; readonly ready: Row[] } {
  const updated = [...rows];
  let ready: Row[] = [];
  for (const [n, rev] of accepted) {
    const existing = updated[n - 1];
    if (existing === undefined) continue;
    const item =
      truthy(rev.candidate_sha256) || truthy(rev._manifest_bound)
        ? (updated[n - 1] = { ...existing, head: rev.head, dirty: false })
        : existing;
    ready.push(item);
  }
  if (limitRun !== null && limitRun !== "") {
    ready = ready.filter((row) => runKey(row.run_id) === limitRun);
    if (ready.length === 0)
      throw recovery === null
        ? new Defer("missing recovery text for _limit_run")
        : new LandingError(recovery);
  }
  return { rows: updated, ready };
}
