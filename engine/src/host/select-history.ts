import { aliasRepo, type Aliases } from "../commands/landing/identity.ts";
import { portedRef, refIdentity } from "../commands/ledger/attempt.ts";
import { entryRole } from "../commands/review/ledger-fields.ts";
import { capRefKey } from "../commands/review/review-rows.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  ambiguousPath,
  parseGithubForge,
  refMatchesForge,
  safeShortLabel,
  hasParentLink,
  CONTROLS,
  PICK_HISTORY,
  isRecord,
  LOCAL_KEYS,
  UNVERIFIED_KEYS,
  plainLocal,
  ROUTE_SEG,
} from "./other-identity.ts";
import { distinctIssuePick, sameIdentity } from "./pick-labels.ts";

type PlainObject = Record<string, unknown>;
/** A verdict of select's history. `tentative` is a row only newly read natively: it admits the call
 * only when no review round or cap decision exists anywhere under the number. */
export type History = "round" | "skip" | "uncertain" | "tentative" | "guarded" | undefined;
/** Python's `ref_shadow`: the list of readers' differences it stamps on a row. The reader wraps a
 * decimal in an object of its own, which is no difference. */
export const wellFormedShadow = (shadow: unknown): boolean =>
  Array.isArray(shadow) &&
  shadow.every((entry) => isRecord(entry) && !Object.hasOwn(entry, "\u0000float"));
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([1-9][0-9]*)\Z`, "i");
const PICKS = new Set<unknown>([
  "select",
  "select-receipt",
  "select-floor",
  "dispatch-check",
  "complete",
  "escalate",
]);

export function plainForeign(row: PlainObject): boolean {
  // Python's _compact filters cap decisions by role before the cap reader sees them.
  // Rounds survive for every role. Other events cannot produce a cap advisory.
  if (row.event === "review-cap" && entryRole(row) !== "implementer") return false;
  const links = row.linked_issues;
  return (
    !hasParentLink(row) &&
    !CONTROLS.some((f) => Boolean(row[f])) &&
    (links === undefined || (Array.isArray(links) && links.length === 0)) &&
    safeShortLabel(row.ref)
  );
}

export function foreignPr(
  row: PlainObject,
  number: string,
  remotes: () => ReadonlySet<string> | undefined,
): boolean | undefined {
  if (!plainForeign(row) || !isRecord(row.ref_identity)) return;
  const fact = parseGithubForge(row.ref_identity);
  if (fact?.kind !== "pr" || fact.itemId !== number || ambiguousPath(fact.repoPath)) return;
  const proof = row.ref_identity.proof;
  const endpoint = "github.com/" + fact.repoPath;
  if (
    !isRecord(proof) ||
    proof.fetch !== endpoint ||
    ROUTE_SEG.test("-" + String(cleanRef(fact.repoPath)) + "-")
  )
    return;
  if (
    typeof row.ref !== "string" ||
    !refMatchesForge(row.ref, endpoint + "#" + number, fact.repoPath, fact)
  )
    return;
  if (remotes()?.has(endpoint) !== false) return;
  if (row.event === "review-round" || row.event === "review-cap") return true;
  return PICK_HISTORY.has(row.event) ? false : undefined;
}

function ownPick(
  row: PlainObject,
  subject: { repo: string; identity: PlainObject },
  number: string,
): boolean {
  if (!PICKS.has(row.event) || !safeShortLabel(row.ref) || SHORT.exec(row.ref)?.[1] !== number)
    return false;
  const held = row.ref_identity;
  if (row.ref_shadow !== undefined && !wellFormedShadow(row.ref_shadow)) return false;
  if (sameIdentity(held, subject.identity)) return true;
  if (!isRecord(held) || held.version !== 1) return false;
  if (held.kind === "local")
    return (
      Object.keys(held).every((k) => LOCAL_KEYS.has(k)) &&
      held.external === "unverified" &&
      held.namespace === subject.repo &&
      held.local_id === row.ref
    );
  return (
    Object.keys(held).every((k) => UNVERIFIED_KEYS.has(k)) &&
    held.kind === "unverified" &&
    (held.item_kind === "unknown" || held.item_kind === "pr") &&
    held.claim === "" &&
    held.item_id === number
  );
}

function plainHistory(row: PlainObject, repo: string, aliases?: Aliases): boolean {
  const rowRepo =
    aliases === undefined || row.event === "implementation"
      ? row.repo
      : aliasRepo(row.repo, aliases);
  return rowRepo === repo && !hasParentLink(row) && !CONTROLS.some((field) => Boolean(row[field]));
}

/** Only review rounds and cap decisions enter selection's cap history. A prior pick or
 * implementation can still supply identity evidence, so require a consistent stored label. */
export function selectHistoryRow(
  row: PlainObject,
  subject: {
    repo: string;
    ref: string;
    identity: PlainObject;
    aliases?: Aliases;
    trackedImplementer?: true;
  },
): History {
  if (!plainHistory(row, subject.repo, subject.aliases)) return;
  const label = row.ref;
  if (!safeShortLabel(label) || subject.ref.length >= 64) return;
  const number = SHORT.exec(subject.ref)?.[1];
  if (number !== undefined && subject.identity.kind !== "pr" && ownPick(row, subject, number))
    return "skip";
  if (row.ref_shadow === undefined) return unmarkedHistory(row, label, subject);
  return shadowedHistory(row, label, subject);
}

/** A shadow mark on earlier pick work says nothing about rounds or caps. The row must still pass
 * every other identity rule; an implementation is authorship evidence and stays Python's. */
function shadowedHistory(
  row: PlainObject,
  label: string,
  subject: { repo: string; ref: string; identity: PlainObject; trackedImplementer?: true },
): History {
  if (!PICK_HISTORY.has(row.event) || row.event === "implementation") return;
  if (!wellFormedShadow(row.ref_shadow)) return;
  return unmarkedHistory(row, label, subject) === undefined ? undefined : "tentative";
}

function unmarkedHistory(
  row: PlainObject,
  label: string,
  subject: { repo: string; ref: string; identity: PlainObject; trackedImplementer?: true },
): "round" | "skip" | "uncertain" | undefined {
  const round = row.event === "review-round";
  if (!round && !PICK_HISTORY.has(row.event)) return;
  if (ambiguousPath(subject.identity.repo_path)) return;
  if (subject.trackedImplementer && distinctIssuePick(row, subject.identity)) return "uncertain";
  const fact = parseGithubForge(row.ref_identity);
  if (fact === undefined) return selectionLabel(row, label, subject, round);
  if (fact.kind !== "pr" || ambiguousPath(fact.repoPath)) return;
  const canonical = `github.com/${fact.repoPath}#${fact.itemId}`;
  if (!refMatchesForge(label, canonical, fact.repoPath, fact)) return;
  if (subject.identity.kind === "pr" && subject.ref !== canonical) return;
  if (!round) return subject.ref === canonical ? "skip" : "uncertain";
  // A URL route can prove the very same PR yet have a different cap key. Python
  // reports that disagreement and marks the new receipt.
  if (canonical === subject.ref && capRefKey(label) === capRefKey(subject.ref)) return "round";
  return;
}

function selectionLabel(
  row: PlainObject,
  label: string,
  subject: { repo: string; ref: string; identity: PlainObject },
  round: boolean,
): "round" | "skip" | "uncertain" | undefined {
  if (!portedRef(label)) return;
  if (
    row.ref_identity !== undefined &&
    !sameIdentity(row.ref_identity, refIdentity(subject.repo, label))
  )
    return;
  if (
    plainLocal(subject.ref) &&
    subject.identity.kind === "local" &&
    subject.identity.external === undefined &&
    row.ref_identity === undefined &&
    label === subject.ref
  )
    return round ? "round" : "skip";
  if (
    plainLocal(subject.ref) &&
    plainLocal(label) &&
    row.ref_identity !== undefined &&
    capRefKey(label) !== capRefKey(subject.ref)
  )
    return "skip";
  return round ? undefined : "uncertain";
}
