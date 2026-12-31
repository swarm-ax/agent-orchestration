// Which ledger rows count for the item `escalate` reads.
import { aliasRepo } from "../commands/landing/identity.ts";
import { refIdentity } from "../commands/ledger/attempt.ts";
import { ledgerRefKey } from "../commands/review/ledger-fields.ts";
import { validDigest } from "../commands/review/manifest.ts";
import { capRefKey } from "../commands/review/review-rows.ts";
import { CONTROLS, hasParentLink, isRecord, sameIdentity } from "../host/other-identity.ts";
import type { HeldItem } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

/** Corrections only bind a prior row to a proven forge PR or issue. */
export function requireResolvedCorrections(rows: SelectHost["rows"]): void {
  for (const row of rows)
    if (
      row.event === "identity-correction" &&
      typeof row.row_digest === "string" &&
      isRecord(row.identity) &&
      (row.identity.kind === "pr" || row.identity.kind === "issue")
    )
      deferNow("escalation history needs Python");
}

function unresolvedLink(row: SelectHost["rows"][number], findings: boolean): boolean {
  // Scope can inherit from a real parent digest. A malformed digest cannot name a ledger row.
  const { parent_digest: digest, ...fields } = row;
  return (
    validDigest(digest) ||
    hasParentLink(fields) ||
    CONTROLS.some(
      (field) =>
        (!(findings && row.event === "review-round") || field !== "cap_decision") &&
        Boolean(row[field]),
    )
  );
}

/** Legacy numbered escalation history may predate the repository and identity fields. */
export function unscopedNumberedRow(
  row: SelectHost["rows"][number],
  { item }: Pick<HeldItem, "item">,
): boolean {
  return (
    (row.event === "escalate" || row.event === "select") &&
    (row.repo === undefined || row.repo === null || row.repo === "") &&
    row.ref_identity === undefined &&
    item.number !== undefined &&
    capRefKey(row.ref) === capRefKey(item.ref) &&
    !unresolvedLink(row, false)
  );
}

function matchesEscalationRef(
  ref: string,
  identity: unknown,
  item: HeldItem["item"],
  findings: boolean,
): boolean {
  return identity === undefined
    ? (findings ? ref : ledgerRefKey(ref)) === item.ref
    : ref === item.ref && sameIdentity(identity, item.identity);
}

/** Whether a row counts for the item. Python also counts one it cannot tell apart: that defers. */
export function belongs(
  row: SelectHost["rows"][number],
  { item, repo }: HeldItem,
  findings = false,
): boolean {
  const { ref, ref_identity: identity } = row;
  if (typeof ref !== "string") return false;
  const linked = unresolvedLink(row, findings);
  const project = item.aliases === undefined ? row.repo : aliasRepo(row.repo, item.aliases);
  const bare = identity === undefined;
  if (!linked && project === repo && matchesEscalationRef(ref, identity, item, findings))
    return true;
  if (!findings && unscopedNumberedRow(row, { item })) return true;
  if (findings && ledgerRefKey(ref) === item.ref) deferNow("escalation history needs Python");
  const plain = bare || sameIdentity(identity, refIdentity(String(row.repo), ref));
  if (!linked && plain && capRefKey(ref) !== capRefKey(item.ref)) return false;
  if (linked || item.names(ref) || (!bare && item.names(JSON.stringify(identity))))
    deferNow("escalation history needs Python");
  return false;
}
