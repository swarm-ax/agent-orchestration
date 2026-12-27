// The incoming reviewer turn against the rows recorded on equivalent refs: legacy_keys and historical
// (orch_gate_identity_runs.py), _round_evidence and _moved_review (orch_review_rounds.py).
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { decodedRun, runKey, sameRun } from "./resolutions.ts";
import { pyEquals } from "./values.ts";

/** A row with its position: a ledger position, or the `(ref, run key)` slot of a peer row. */
export type Positioned<P> = readonly [position: P, row: Row];
/** A peer review row under its `(ref, run key)` slot, in the order Python's dict keeps them. */
export type Peer = readonly [ref: unknown, original: string | undefined, row: Row];
/** `_refs.shadow_match(row, admitted, "moved", repo)`; without an identity snapshot it is `admitted`. */
export type ShadowMatch = (row: Row, admitted: boolean) => boolean;

const EVIDENCE =
  "base head delta_from scope old_base old_head result finding_classes unexecuted items".split(" ");

const runField = (row: Row) => (Object.hasOwn(row, "worker_run") ? "worker_run" : "run_id");

/** `legacy_keys`: a decoded spelling maps to its only encoded spelling unless an exact row holds it. */
export function legacyKeys(rows: Iterable<Row>): Map<string, string> {
  const candidates = new Map<string, Set<string>>();
  const exact = new Set<string>();
  for (const row of rows) {
    const value = runKey(row[runField(row)]);
    if (value === undefined) continue;
    if (truthy(row.exact_run)) exact.add(value);
    if (!value.includes("%")) continue;
    const decoded = decodedRun(value);
    candidates.set(decoded, (candidates.get(decoded) ?? new Set<string>()).add(value));
  }
  const aliases = new Map<string, string>();
  for (const [alias, values] of Array.from(candidates))
    if (values.size === 1 && !exact.has(alias)) aliases.set(alias, Array.from(values)[0] ?? alias);
  return aliases;
}

function projected(row: Row, aliases: ReadonlyMap<string, string>): Row {
  if (truthy(row.exact_run)) return row;
  const field = runField(row);
  const value = runKey(row[field]);
  const alias = value === undefined ? undefined : aliases.get(value);
  const changes: Record<string, unknown> = alias === undefined ? {} : { [field]: alias };
  if (Array.isArray(row.resolves))
    changes.resolves = row.resolves.map((run: unknown) =>
      typeof run === "string" ? (aliases.get(run) ?? run) : run,
    );
  return Object.keys(changes).length > 0 ? { ...row, ...changes } : row;
}

/** `historical`: legacy decoded run references projected onto their exact keys, read-only. */
export function historical<P>(
  rows: readonly Positioned<P>[],
  options: { readonly evidence?: (row: Row) => unknown; readonly candidate?: unknown } = {},
): readonly Positioned<P>[] {
  const { evidence, candidate } = options;
  const incoming: Row[] = truthy(candidate) ? [{ run_id: candidate, exact_run: true }] : [];
  const aliases = legacyKeys([...rows.map(([, row]) => row), ...incoming]);
  if (aliases.size > 0 && evidence !== undefined) {
    const latest = new Map<string | undefined, Row>();
    for (const [, row] of rows)
      if (row.event === "review-round") latest.set(runKey(row.run_id), row);
    for (const [old, renamed] of Array.from(aliases)) {
      const [left, right] = [latest.get(old), latest.get(renamed)];
      if (left !== undefined && right !== undefined && !pyEquals(evidence(left), evidence(right)))
        aliases.delete(old);
    }
  }
  if (aliases.size === 0) return rows;
  return rows.map(([position, row]) => [position, projected(row, aliases)] as const);
}

/** `_round_evidence`: the fields a replayed turn must keep. */
export function roundEvidence(row: Row): unknown[] {
  return EVIDENCE.map((field) => {
    const value = row[field];
    if (truthy(value)) return value;
    return field === "result" ? "findings" : null;
  });
}

/** `_moved_review`: the first peer row of this turn recorded with other evidence, as `[original, row]`. */
export function movedReview(
  peers: readonly Peer[],
  record: Row,
  shadowMatch: ShadowMatch,
): readonly [string | undefined, Row] | undefined {
  const runId = record.run_id;
  const slots = peers.map(([ref, original, row]) => [[ref, original], row] as const);
  const incoming = roundEvidence(record);
  for (const [[ref, original], row] of historical(slots, { candidate: runId })) {
    if (!sameRun(row.run_id, runId)) continue;
    const stored = roundEvidence(row);
    if (sameRun(original, runId)) {
      if (
        shadowMatch(row, pyEquals(ref, record.ref)) ||
        stored.every((old, at) => old === null || pyEquals(old, incoming[at]))
      )
        continue;
    } else if (pyEquals(stored, incoming)) continue;
    return [original, row];
  }
  return undefined;
}
