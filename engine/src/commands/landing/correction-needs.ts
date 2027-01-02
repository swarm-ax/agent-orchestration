// Whether the ledger leaves open which project owns the request, so an identity must be corrected.
import { cleanRef } from "../review/node-round-adapters.ts";
import { isEligibleReview, type possibleReviewSpend } from "../review/possible-spend.ts";
import { Defer } from "../review/report-text.ts";
import { pyTruthy } from "../review/round-adapters.ts";
import { rawClaim } from "../review/round-claim.ts";
import type { AliasRequest, Subject } from "./alias-request.ts";

type View = ReturnType<typeof possibleReviewSpend>;
const nonblank = (value: unknown): string =>
  typeof value === "string" && value.trim() !== "" ? value : "";

/** Python's `exact_subject`: the row states the request as given, or as the ledger stores it. */
function exact(
  { item }: View["unresolved"][number],
  raw: string,
  conflicts: View["conflictingDigests"],
) {
  const ref = item.row.get("ref");
  if (item.denyOnly || item.component === "route" || item.prefix || conflicts.has(item.digest))
    return false;
  if (ref === raw) return true;
  const asked = rawClaim(raw);
  const { authority, witnesses } = item.source.derivation;
  return (
    asked !== undefined &&
    asked[0] !== "" &&
    ref === cleanRef(raw) &&
    witnesses.some(({ value }) => value === asked[2]) &&
    (authority.ok || authority.safeHint === undefined)
  );
}

/** Whether Python would ask to correct an identity. */
export function needsCorrection(view: View, { raw, rows }: Subject): boolean {
  const { unresolved, possibleSpend, spendLimit } = view;
  const atLimit = possibleSpend >= spendLimit;
  const projects = new Set(unresolved.map((r) => nonblank(r.item.row.get("repo"))));
  const cleaned = cleanRef(raw);
  const inconsistent = unresolved.some((r) => r.blocking && r.item.row.get("ref") !== cleaned);
  const proven = rows.some((r) => r.relation === "same");
  // Only a ref that names its repository can be another project's.
  const external =
    rawClaim(raw)?.[0].includes("/") === true &&
    unresolved.some(
      ({ item: { component: c } }) => c === "authority" || (c === "project" && !proven),
    );
  const eligible = unresolved.some(({ item }) => isEligibleReview(item.row));
  if (atLimit && projects.size === 1 && (inconsistent || (eligible && external))) return true;
  return unresolved.some((row) => {
    const { item, event, cap, blocking } = row;
    return (
      !exact(row, raw, view.conflictingDigests) &&
      (atLimit ||
        blocking ||
        cap ||
        event === "review-cap" ||
        ["pin", "pinned", "disputed_authorship", "author_conflict"].some((k) =>
          pyTruthy(item.row.get(k)),
        ))
    );
  });
}

/**
 * Whether a correction this port does not settle can change the identity of a row that counts.
 * Before any forge read Python still answers it.
 */
export function unsettled({ corrected, source }: AliasRequest, { rows }: Subject): boolean {
  const open = rows.some((r) => corrected.unproven.has(r.digest) && r.reason !== "no_candidate");
  if (open && source !== "live") throw new Defer("landing identity correction");
  return open;
}
