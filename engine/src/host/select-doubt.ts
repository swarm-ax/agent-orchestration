// What a scan of the ledger could not settle for an item, and when that stops the call.
import { deferNow } from "../commands-dispatch/result.ts";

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
 * `select` passes, also yields to another repository's round or cap. */
export function requireSettled(
  doubts: ReadonlySet<unknown>,
  ownHistory: boolean,
  passed: ReadonlySet<unknown>,
): void {
  const tentative = doubts.has("tentative");
  if (
    ((tentative || doubts.has("uncertain")) && ownHistory) ||
    (tentative && passed.has("review-round"))
  )
    deferNow("other rows name the pull request");
}
