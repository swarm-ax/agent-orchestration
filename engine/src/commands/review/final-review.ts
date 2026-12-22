// The final review after the cap: check_result (orch_review_cap.py) and _identified_review_run
// (orch_review_range_evidence.py).
import { isAscii, isProviderModelEffort } from "../../commands-dispatch/pycompat.ts";
import { isMap, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";
import { REVIEW_CAP_BLOCKING_CLASSES } from "./report.ts";
import { runKey, sameRun } from "./resolutions.ts";
import type { Retry } from "./resolutions.ts";
import { PythonRaises, asPython, need, pyEquals } from "./values.ts";

/** `cap_command(ref, repo)`: the `review-round --cap` command, rendered by the command entry. */
export type CapCommand = (ref: unknown, repo: unknown) => string;
export type FinalReview =
  | { readonly kind: "decided"; readonly cap_decision: "land" | "close-and-redesign" }
  | { readonly kind: "invalid"; readonly message: string };

/** `_identified_review_run`: a reviewer run with a parseable `provider:model@effort`. */
export function identifiedReviewRun(row: Row): boolean {
  const { run_id: run, provider, model, effort } = row;
  if (typeof run !== "string" || runKey(run) === undefined || row.role !== "reviewer") return false;
  if (typeof provider !== "string" || typeof model !== "string" || typeof effort !== "string")
    return false;
  const text = `${provider}:${model}@${effort}`;
  if (!isAscii(text)) throw new Defer("_parse_pme needs str.isprintable and str.isspace");
  return isProviderModelEffort(text);
}

/** Python `kind in classes` for the value `finding_classes or {}` holds. */
function holds(classes: unknown, kind: string): boolean {
  if (isMap(classes)) return Object.hasOwn(classes, kind);
  if (Array.isArray(classes)) return classes.some((value) => pyEquals(value, kind));
  if (typeof classes === "string") return classes.includes(kind);
  throw new PythonRaises("finding classes are not iterable");
}

/**
 * `check_result`: the final review of the range the cap decision pinned, run by its worker. Returns
 * the cap decision the row records, or the action that repairs the row.
 */
function finalReview(
  row: Row,
  decision: Row,
  final: unknown,
  capCommand: CapCommand,
  retry: Retry,
): FinalReview {
  const invalid = (message: string): FinalReview => ({ kind: "invalid", message });
  if (
    need(decision, "decision") !== "final-review" ||
    truthy(final) ||
    !sameRun(decision.worker_run, need(row, "run_id"))
  )
    return invalid("run " + capCommand(need(row, "ref"), need(row, "repo")));
  const [base, head] = [need(decision, "base"), need(decision, "head")];
  if (
    !pyEquals(row.base, base) ||
    !pyEquals(row.head, head) ||
    row.dirty !== false ||
    truthy(row.delta_from) ||
    truthy(row.scope)
  ) {
    const pinned = { ...row, base, head, delta_from: null };
    return invalid("record a clean-tree full review of the pinned range with " + retry(pinned, []));
  }
  if (!identifiedReviewRun(row))
    return invalid("record the pinned reviewer identity and evidence with " + retry(row, []));
  const classes = truthy(row.finding_classes) ? row.finding_classes : {};
  const result = need(row, "result");
  const blocking =
    result === "regression" || REVIEW_CAP_BLOCKING_CLASSES.some((kind) => holds(classes, kind));
  if (result !== "clean" && !blocking && !truthy(classes))
    return invalid(
      "classify the final review findings using --finding-class and rerun with the same --run-id",
    );
  return { kind: "decided", cap_decision: blocking ? "close-and-redesign" : "land" };
}
export const checkFinalReview = asPython(finalReview, (row, decision, final) => [
  row,
  decision,
  final,
]);
