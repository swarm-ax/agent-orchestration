import * as rev from "../review/entry.ts";
import { defer } from "../review/node-round-helpers.ts";
type Row = rev.Row;
const SCOPE = new Set<unknown>(["implementation", "select", "scope"]);
export const deferredFields =
  "scope old_base old_head candidate_sha256 candidate_manifest_sha256 unexecuted adjudication_ids".split(
    " ",
  );

export function fieldsForReview(
  run: unknown,
  scope: unknown,
  expected: unknown,
  exact: boolean,
): readonly string[] {
  return typeof expected === "string" && run === expected && scope === "merge-resolution" && exact
    ? deferredFields.filter((k) => !["scope", "old_base", "old_head"].includes(k))
    : deferredFields;
}
export function checkRow(
  r: Row,
  ref: string,
  sC: boolean,
  b: string,
  h?: string,
  mergeRun?: unknown,
): void {
  if (r.event === "review-cap" && sC && r.ref !== ref) defer("review-cap label");
  if (SCOPE.has(r.event)) defer("scope event");
  if (r.event !== "review-round") return;
  if (r.ref !== ref || !rev.truthy(r.base) || r.dirty !== false) defer("alt-unbound-dirty");
  for (const k of fieldsForReview(r.run_id, r.scope, mergeRun, r.base === b && r.head === h))
    if (Object.hasOwn(r, k)) defer("review " + k);
  if (
    (r.base !== b || r.head !== h || rev.truthy(r.delta_from) || r.resolves !== undefined) &&
    (!rev.reviewRowShape(r) || rev.runKey(r.run_id) === undefined)
  )
    defer("cross-range");
}
