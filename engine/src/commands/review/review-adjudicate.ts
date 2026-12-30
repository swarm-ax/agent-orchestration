// The read side of orch_review_adjudicate.py: `adjudication_history`, `identifier` and `attach`.
// Write-side `--adjudicate` lives in `adjudicate.ts`.
import { createHash } from "node:crypto";

import { PyValueError } from "../landing/forge/errors.ts";
import { sortedDumps } from "../landing/forge/markers.ts";
import { isDict, type PyJson } from "../landing/forge/py-json.ts";
import { reviewEntries } from "./ledger-read.ts";
import { isMap, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";
import { sameRun } from "./resolutions.ts";

export { deferralReason } from "../shared/result.ts";

const EVENT = "ReviewFindingAdjudicated";
const DISPOSITIONS = new Set(["follow-up", "accepted-risk"]);
const MALFORMED = "restore malformed adjudication evidence and rerun land-check";
const INJECTED = "remove injected dispositions from the raw review ledger and rerun land-check";
const NO_ITEMS = "restore the original review items and rerun land-check";
const UNPROVEN = "restore the missing adjudication ledger evidence and rerun land-check";

/** The `data` of one adjudication event. */
type Disposition = Readonly<Record<string, string>>;
/** Every ranking row of the ledger, read only when a round names an adjudication. */
export type History = () => Iterable<Row>;

const isDisposition = (data: unknown): data is Disposition =>
  isMap(data) &&
  typeof data.adjudication_id === "string" &&
  Object.values(data).every((value) => typeof value === "string");

/** `adjudication_history` by ID; one malformed event anywhere in the ledger refuses the read. */
function adjudicationHistory(rows: Iterable<Row>): Map<string, Disposition> {
  const events = new Map<string, Disposition>();
  for (const row of rows) {
    if (row.event !== EVENT) continue;
    if (!isDisposition(row.data)) throw new PyValueError(MALFORMED);
    events.set(row.data.adjudication_id ?? "", row.data);
  }
  return events;
}

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new Defer("an adjudicated round without its text fields");
  return value;
}

/** `identifier`: the digest of the disposition as bound to this round. */
export function adjudicationIdentifier(data: Disposition, row: Row): string {
  const run = text(row, "run_id");
  const payload = new Map<string, PyJson>();
  for (const [key, value] of Object.entries(data)) payload.set(key, value);
  payload.set("repo", text(row, "repo"));
  payload.set("ref", text(row, "ref"));
  payload.set("round_run_id", run);
  payload.set("fencing_token", truthy(row.head) ? text(row, "head") : run);
  payload.delete("adjudication_id");
  return createHash("sha256").update(sortedDumps(payload), "utf8").digest("hex");
}

/** Reads every `ReviewFindingAdjudicated` row from the ledger for `attach` or deduplication. */
export function readAdjudicationRows(path: string): Row[] {
  const out: Row[] = [];
  for (const [, raw] of reviewEntries(path, { events: [EVENT], strict: true })) {
    const data = raw.get("data");
    if (isDict(data)) {
      const plain: Record<string, unknown> = {};
      data.forEach((value, key) => {
        plain[key] = value;
      });
      out.push({ event: EVENT, data: plain });
    } else {
      out.push({ event: EVENT, data });
    }
  }
  return out;
}

/** The `item[...]` and `d[...]` reads of `attach`, which raise KeyError on a missing key. */
function keyed(value: unknown): { readonly finding_id: unknown; readonly original_class: unknown } {
  if (!isMap(value) || value.finding_id === undefined || value.original_class === undefined)
    throw new Defer("an adjudication or item without its keys");
  return { finding_id: value.finding_id, original_class: value.original_class };
}

function linked(row: Row, events: ReadonlyMap<string, Disposition>): Disposition[] {
  const { adjudication_ids: ids, items } = row;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string") || !Array.isArray(items))
    throw new PyValueError(NO_ITEMS);
  const out: Disposition[] = [];
  for (const id of ids) {
    const d = events.get(id);
    if (
      d === undefined ||
      adjudicationIdentifier(d, row) !== id ||
      !sameRun(d.round_run_id, row.run_id) ||
      d.actor_role !== "orchestrator" ||
      d.original_class === "ci-fail" ||
      !DISPOSITIONS.has(d.adjudicated_class ?? "") ||
      out.some((old) => old.finding_id === d.finding_id)
    )
      throw new PyValueError(UNPROVEN);
    const wanted = keyed(d);
    const matches = items
      .map(keyed)
      .some(
        (item) =>
          item.finding_id === wanted.finding_id && item.original_class === wanted.original_class,
      );
    if (!matches) throw new PyValueError(UNPROVEN);
    out.push(d);
  }
  return out;
}

export type Attached = { readonly rows: readonly Row[] } | { readonly message: string };

function proven(rows: readonly Row[], history?: History): readonly Row[] {
  if (rows.some((row) => Object.hasOwn(row, "_adjudications"))) throw new PyValueError(INJECTED);
  if (!rows.some((row) => truthy(row.adjudication_ids))) return rows;
  if (history === undefined) throw new Defer("adjudicated rounds need the adjudication history");
  const events = adjudicationHistory(history());
  return rows.map((row) =>
    truthy(row.adjudication_ids) ? { ...row, _adjudications: linked(row, events) } : row,
  );
}

/**
 * `attach`: each adjudicated round gains its proven `_adjudications`, or Python's refusal. A
 * caller that gives no `history` defers on an adjudicated round.
 */
export function attach(rows: readonly Row[], history?: History): Attached {
  try {
    return { rows: proven(rows, history) };
  } catch (error) {
    if (error instanceof PyValueError) return { message: error.message };
    throw error;
  }
}
