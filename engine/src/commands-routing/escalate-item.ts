// Which ledger rows count for the item `escalate` reads.
import { aliasRepo } from "../commands/landing/identity.ts";
import { refIdentity } from "../commands/ledger/attempt.ts";
import { ledgerRefKey } from "../commands/review/ledger-fields.ts";
import { validDigest } from "../commands/review/manifest.ts";
import { capRefKey } from "../commands/review/review-rows.ts";
import {
  ambiguousPath,
  CONTROLS,
  hasParentLink,
  isRecord,
  LOCAL_KEYS,
  parseGithubForge,
  plainLocal,
  refMatchesForge,
  sameIdentity,
  UNVERIFIED_KEYS,
} from "../host/other-identity.ts";
import { pythonRegex } from "../parity/regex.ts";
import type { HeldItem } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

type Item = HeldItem["item"];

const NEEDS_PYTHON = "escalation history needs Python";
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?0*([0-9]+)\Z`, "i");
const SHORT_PR = pythonRegex("^pr", "i");

/** Corrections only bind a prior row to a proven forge PR or issue. */
export function requireResolvedCorrections(rows: SelectHost["rows"]): void {
  for (const row of rows)
    if (
      row.event === "identity-correction" &&
      typeof row.row_digest === "string" &&
      isRecord(row.identity) &&
      (row.identity.kind === "pr" || row.identity.kind === "issue")
    )
      deferNow(NEEDS_PYTHON);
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

/** What Python proves between a row and the item: the very same one, or one it cannot tell apart. */
type Relation = "same" | "unresolved" | undefined;

/** Whether the call typed the item exactly as the ledger labels it. */
const typedAsLabel = ({ ref, identity }: Item): boolean =>
  identity.kind === "local"
    ? identity.local_id === ref
    : identity.kind === "unverified" && !SHORT_PR.test(ref);

/** A local identity of the item's project, under any spelling the ledger cleans to its label. */
function ownLocal(identity: unknown, ref: string, { repo, aliases }: Item): boolean {
  if (!isRecord(identity) || !Object.keys(identity).every((key) => LOCAL_KEYS.has(key)))
    return false;
  const { version, kind, namespace, local_id: localId, external } = identity;
  const project = aliases === undefined ? namespace : aliasRepo(namespace, aliases);
  return (
    version === 1 &&
    kind === "local" &&
    project === repo &&
    typeof localId === "string" &&
    ledgerRefKey(localId) === ref &&
    (external === undefined || (external === "unverified" && localId === ref))
  );
}

/** `41`, `#41` and `pr-41` name one number, which no repository proves. */
function shortNumber(ref: string, identity: unknown, item: Item): boolean {
  if (SHORT.exec(ref)?.[1] !== item.number) return false;
  if (identity === undefined || ownLocal(identity, ref, item)) return true;
  return (
    isRecord(identity) &&
    Object.keys(identity).every((key) => UNVERIFIED_KEYS.has(key)) &&
    identity.version === 1 &&
    identity.kind === "unverified" &&
    identity.claim === "" &&
    typeof identity.item_id === "string" &&
    capRefKey(`#${identity.item_id}`) === `PR-${item.number}`
  );
}

/** A row of the item's own project against the item. A row that proves neither defers. */
function relation(ref: string, identity: unknown, item: Item): Relation {
  if (sameIdentity(identity, item.identity) && ref === item.ref)
    return item.identity.kind === "unverified" ? "unresolved" : "same";
  if (ref === item.ref && (identity === undefined || ownLocal(identity, ref, item)))
    return "unresolved";
  if (item.number !== undefined) {
    if (shortNumber(ref, identity, item)) return "unresolved";
    const fact = parseGithubForge(identity);
    if (fact !== undefined) {
      const canonical = `github.com/${fact.repoPath}#${fact.itemId}`;
      const spelled = refMatchesForge(ref, canonical, fact.repoPath, fact);
      if (!spelled || fact.kind !== "pr" || ambiguousPath(fact.repoPath))
        return deferNow(NEEDS_PYTHON);
      if (fact.itemId !== item.number) return undefined;
      if (item.identity.kind !== "pr") return "unresolved";
      // Another repository's pull request recorded for this project is a conflict Python reports.
      return fact.repoPath === item.identity.repo_path ? "same" : deferNow(NEEDS_PYTHON);
    }
  }
  const plain = identity === undefined || sameIdentity(identity, refIdentity(item.repo, ref));
  return plain && plainLocal(ref) && capRefKey(ref) !== capRefKey(item.ref)
    ? undefined
    : deferNow(NEEDS_PYTHON);
}

/** The findings total takes a row it cannot tell apart only under the typed label, or when it
 * blocks. Escalations take every such row, so that another spelling cannot reset the cap. */
function countsUnresolved(row: SelectHost["rows"][number], item: Item, findings: boolean): boolean {
  if (!findings || (row.ref === item.ref && typedAsLabel(item))) return true;
  if (row.result === "findings") return true;
  // A later round of a proven run counts with it, whatever its own row proves.
  if (row.event === "review-round" && item.identity.kind === "pr") deferNow(NEEDS_PYTHON);
  return false;
}

/** Whether a row counts for the item. Python also counts one it cannot tell apart. */
export function belongs(
  row: SelectHost["rows"][number],
  { item, repo }: Pick<HeldItem, "item" | "repo">,
  findings = false,
): boolean {
  const { ref, ref_identity: identity } = row;
  if (typeof ref !== "string") return false;
  if (unresolvedLink(row, findings)) deferNow(NEEDS_PYTHON);
  if (!findings && unscopedNumberedRow(row, { item })) return true;
  const label = ledgerRefKey(ref) ?? "";
  const texts = [ref, label, identity === undefined ? "" : JSON.stringify(identity)];
  if (!texts.some((text) => item.names(text))) return false;
  const project = item.aliases === undefined ? row.repo : aliasRepo(row.repo, item.aliases);
  if (project !== repo) {
    // The rows of another repository's own item, which the review hold passes over too.
    if (typeof project !== "string" || item.elsewhere(row, true) === undefined)
      deferNow(NEEDS_PYTHON);
    return false;
  }
  if (findings && label !== ref) deferNow(NEEDS_PYTHON);
  const found = relation(label, identity, item);
  return found === "same" || (found !== undefined && countsUnresolved(row, item, findings));
}
