// B7a P6a: `_landing_rows`, `_review_decisions`, and `ready_reviews` / `_budget_ready`.
import { cleanRef } from "../../projection/clean-ref.ts";
import type { Entry } from "../review/ledger-read.ts";
import { historical, roundEvidence, type Positioned } from "../review/moved.ts";
import { reviewOutcome, type ReviewOptions } from "../review/outcome.ts";
import { truthy, type Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import { reviewRowShape, runKey } from "../review/resolutions.ts";
import { reviewRow } from "../review/row-types.ts";
import * as legacy from "./legacy-item-refs.ts";
import { LandingError } from "./stop.ts";

export interface LandingRowsInput {
  readonly entries: readonly Entry[];
  readonly ref: string;
  readonly planRef?: string | undefined;
  readonly repo?: string | null;
  readonly legacyItem?: { ref: string } | null;
  readonly names: ReadonlySet<string>;
  readonly trustedNames: ReadonlySet<string>;
  readonly aliases: legacy.Aliases;
  readonly options: ReviewOptions;
  readonly validate: boolean;
  readonly legacy: boolean;
  readonly holdOnly: boolean;
}

const TELEMETRY = "skill:agent-orchestration";
const hasRangeDiff = (r: Row): boolean =>
  Object.hasOwn(r, "scope") || Object.hasOwn(r, "old_base") || Object.hasOwn(r, "old_head");
function pyRefStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "None";
  throw new Defer("non-text review ref");
}
const matchesRow = (row: Row, names: ReadonlySet<string>, aliases: legacy.Aliases): boolean => {
  const name = legacy.aliasRepo(row.repo, aliases);
  return name !== null && names.has(name);
};
function mappedRow(input: LandingRowsInput, raw: Entry[1]): boolean {
  return (
    !!input.legacyItem &&
    raw.get("ref") === input.legacyItem.ref &&
    typeof input.repo === "string" &&
    input.trustedNames.has(input.repo) &&
    legacy.aliasRepo(raw.get("repo"), input.aliases) === input.repo
  );
}

export function validLegacy(
  row: Row,
  item: Parameters<typeof legacy.legacyIdentity>[1],
  aliases: legacy.Aliases,
): boolean {
  return (
    legacy.legacyIdentity(row, item, aliases) &&
    reviewRowShape(row) &&
    runKey(row.run_id) !== undefined &&
    row.dirty === false &&
    truthy(row.base) &&
    legacy.legacyEvidence(row) &&
    !["_adjudications", "cap_decision", "carb_decision"].some((k) => Object.hasOwn(row, k)) &&
    !hasRangeDiff(row) &&
    !truthy(row.delta_from) &&
    !truthy(row.adjudication_ids) &&
    !truthy(row.candidate_sha256) &&
    !truthy(row.candidate_manifest_sha256) &&
    !truthy(row.resolves) &&
    row.role !== "implementer" &&
    row.role !== "orchestrator"
  );
}

function matchesRef(input: LandingRowsInput, row: Row, ref: unknown): boolean {
  if (input.planRef !== undefined && ref === input.planRef)
    return legacy.aliasRepo(row.repo, input.aliases) === input.repo;
  return ref === input.ref && matchesRow(row, input.names, input.aliases);
}

/** `_landing_rows` (orch_landing_check.py) over streamed review-round entries, without shadow router. */
export function landingRows(input: LandingRowsInput): Row[] {
  const matched: Positioned<readonly [number, unknown]>[] = [];
  const item = legacy.parseForgeItem(input.ref);
  for (const [pos, raw] of input.entries) {
    if (raw.get("component") === TELEMETRY) continue;
    if (raw.get("event") !== "review-round" && raw.get("event") !== "review-cap") continue;
    const mapped = mappedRow(input, raw);
    if (mapped && raw.get("event") === "review-cap")
      throw new LandingError("resolve the legacy review cap before landing or close and redesign");
    if (raw.get("event") !== "review-round") continue;
    const row = reviewRow(raw);
    if (mapped && item) {
      if (!validLegacy(row, item, input.aliases))
        throw new LandingError(
          "repair the invalid legacy review or record a fresh independent review",
        );
      matched.push([[pos, row.ref], row]);
      continue;
    }
    const keep =
      !input.holdOnly ||
      matchesRow(row, input.trustedNames, input.aliases) ||
      Object.hasOwn(row, "unexecuted") ||
      !["clean", "nonblocking"].includes(
        reviewOutcome(row, input.options.max_rounds, input.options),
      );
    if (!keep) continue;
    const ref = input.legacy ? (typeof row.ref === "string" ? cleanRef(row.ref) : null) : row.ref;
    if (matchesRef(input, row, ref)) matched.push([[pos, ref], row]);
  }
  return validatedRounds(matched, input);
}
function validatedRounds(
  matched: Positioned<readonly [number, unknown]>[],
  input: LandingRowsInput,
): Row[] {
  const rounds = new Map<string, Row>();
  for (const [[pos, rowRef], row] of historical(matched, { evidence: roundEvidence })) {
    if (!hasRangeDiff(row) && input.validate && !reviewRowShape(row))
      throw new LandingError("repair the malformed review round in the review ledger");
    const key = JSON.stringify([pyRefStr(rowRef), runKey(row.run_id) ?? pos]);
    const prior = rounds.get(key);
    const replay = prior && input.legacyItem && rowRef === input.legacyItem.ref;
    if (replay === true && JSON.stringify(prior) !== JSON.stringify(row))
      throw new LandingError("reconcile conflicting legacy review rounds for the same run");
    rounds.set(key, row);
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
  for (const [n, row] of reviews)
    if (!["clean", "nonblocking"].includes(reviewOutcome(row, n, options))) blocked.push(row);
    else if (!truthy(row._implementer_run)) accepted.push([n, row]);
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
    ready.push(
      truthy(rev.candidate_sha256) || truthy(rev._manifest_bound)
        ? (updated[n - 1] = { ...existing, head: rev.head, dirty: false })
        : existing,
    );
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

export function legacyCandidate(
  input: LandingRowsInput,
  base: unknown,
  head: unknown,
  excluded: (ref: string, row: Row) => boolean,
): { ref: string; run: string } | null {
  const item = legacy.parseForgeItem(input.ref);
  const repo = input.repo;
  if (!item || input.legacyItem || typeof repo !== "string" || !input.trustedNames.has(repo))
    return null;
  for (const [, raw] of input.entries) {
    if (
      raw.get("component") === TELEMETRY ||
      raw.get("event") !== "review-round" ||
      raw.get("base") !== base ||
      raw.get("head") !== head ||
      legacy.aliasRepo(raw.get("repo"), input.aliases) !== input.repo
    )
      continue;
    const row = reviewRow(raw);
    const ref = row.ref,
      run = runKey(row.run_id);
    if (
      typeof ref !== "string" ||
      run === undefined ||
      legacy.legacyLabel(item, ref) === null ||
      !validLegacy(row, item, input.aliases) ||
      row.result !== "clean" ||
      Object.hasOwn(row, "unexecuted") ||
      reviewOutcome(row, 1, input.options) !== "clean" ||
      excluded(ref, row)
    )
      continue;
    return { run, ref };
  }
  return null;
}
