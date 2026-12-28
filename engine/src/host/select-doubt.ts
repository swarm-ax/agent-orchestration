// What a scan of the ledger could not settle for an item, and when that stops the call.
import { deferNow } from "../commands-dispatch/result.ts";
import { CONTROLS, hasParentLink } from "./other-identity.ts";
import { wellFormedShadow } from "./select-history.ts";

/** Records an own row no tentative one may be read beside, whatever identity it carries: it is
 * authorship, a control, a parent link or a damaged shadow mark. */
export function noteOwn(row: Record<string, unknown>, repo: string, doubts: Set<unknown>): void {
  if (row.repo !== repo) return;
  if (
    row.event === "implementation" ||
    hasParentLink(row) ||
    CONTROLS.some((field) => Boolean(row[field])) ||
    (row.ref_shadow !== undefined && !wellFormedShadow(row.ref_shadow))
  )
    doubts.add("guarded");
}

/** Records another repository's row: a tentative one, or the event Python prints an advisory about.
 * Selection compares both review events through Python's cap reader, which reports one mismatch. */
export function noteElsewhere(
  advised: boolean | "tentative",
  event: unknown,
  { selecting, passed, doubts }: { selecting: boolean; passed: Set<unknown>; doubts: Set<unknown> },
): void {
  if (advised === "tentative") doubts.add(advised);
  else if (advised) passed.add(selecting && event === "review-cap" ? "review-round" : event);
}

/** An uncertain row stops a call with review history of its own. A tentative one, which only
 * `select` passes, also yields to another repository's round or cap and to a guarded own row. */
export function requireSettled(
  doubts: ReadonlySet<unknown>,
  ownHistory: boolean,
  passed: ReadonlySet<unknown>,
): void {
  const tentative = doubts.has("tentative");
  if (
    ((tentative || doubts.has("uncertain")) && ownHistory) ||
    (tentative && (passed.has("review-round") || doubts.has("guarded")))
  )
    deferNow("other rows name the pull request");
}
