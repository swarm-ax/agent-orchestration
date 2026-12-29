// Shared row-to-item relation predicates for `dispatch-check` and `scope`.
import { isAscii, isPrintable } from "../commands-dispatch/pycompat.ts";
import { aliasRepo, type Aliases } from "../commands/landing/identity.ts";
import { preference, strip, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  ambiguousPath,
  CONTROLS,
  hasParentLink,
  isPlainUnverifiedReceipt,
  isRecord,
  parseGithubForge,
  parseGithubRemote,
  plainLocal,
  refMatchesForge,
  ROUTE_SEG,
  safeShortLabel,
  sameIdentity,
} from "./other-identity.ts";
import {
  otherItems,
  unverifiedCheck,
  unverifiedSelect,
  type OtherItemEvidence,
} from "./other-items.ts";

export {
  ambiguousPath,
  hasParentLink,
  isRecord,
  otherItems,
  parseGithubRemote,
  ROUTE_SEG,
  safeShortLabel,
  type OtherItemEvidence,
};

/** Non-empty printable ASCII ref label without the 64-character truncation cap. */
export const safeAsciiLabel = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && isAscii(value) && isPrintable(value);

/** Whether `row` is a non-implementation, non-cap row verified as the same GitHub PR. */
export function ownVerifiedPrRow(
  row: Record<string, unknown>,
  subject: { repo: string; ref: string; path: string; number: string },
): boolean {
  if (row.event === "implementation" || row.event === "review-cap") return false;
  if (row.repo !== subject.repo || hasParentLink(row)) return false;
  if (CONTROLS.some((field) => Boolean(row[field]))) return false;
  const links = row.linked_issues;
  if (links !== undefined && links !== null && (!Array.isArray(links) || links.length > 0))
    return false;
  if (!safeShortLabel(row.ref) || subject.ref.length >= 64) return false;
  const fact = parseGithubForge(row.ref_identity);
  if (
    fact === undefined ||
    fact.kind !== "pr" ||
    fact.repoPath !== subject.path ||
    fact.itemId !== subject.number
  )
    return false;
  return refMatchesForge(row.ref, subject.ref, subject.path, fact);
}

/** Unlinked, range-free, non-blocking `select-receipt` under an unverified spelling of the PR. */
export function isUnlinkedUnverifiedReceipt(
  row: Record<string, unknown>,
  subject: { repo: string; ref: string; number: string },
): boolean {
  return (
    isPlainUnverifiedReceipt(row, subject) &&
    (row.blocking ?? false) === false &&
    (row.linked_issues === undefined ||
      row.linked_issues === null ||
      (Array.isArray(row.linked_issues) && row.linked_issues.length === 0)) &&
    RANGE_FIELDS.every((field) => (row[field] ?? null) === null)
  );
}

// Not `review-round` or `review-cap`, which count, nor the authorship and retro events.
const OLD_WORK = new Set<unknown>([
  "select",
  "select-receipt",
  "select-floor",
  "dispatch-check",
  "complete",
  "escalate",
  "friction",
]);
const ITEM_NUMBER = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const RANGE_FIELDS = ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"];
export const UNPROVEN_LOCAL = pythonRegex(
  String.raw`pull|issue|merge_request|^item\Z|[@?]|[^\x20-\x7e]`,
  "i",
);
const LEGACY_STORE_META = ["idempotency_key", "host_id", "skill_version"];
const LEGACY_FIELDS = new Set([
  ..."event repo ref ts role provider model effort complexity risk reviewer surface ui outcome findings provisional".split(
    " ",
  ),
  ...LEGACY_STORE_META,
]);

/** A short, already-clean local name that Python's `build_scope_entry` decodes as local. */
export const isCleanPlainLocal = (label: string): boolean =>
  plainLocal(label) && cleanRef(label) === label && !UNPROVEN_LOCAL.test(label);

export type LegacyRowPolicy = {
  readonly events: ReadonlySet<unknown>;
  /** Events allowed without a `ref` key (dispatch `ambiguousHistory`: `retro`; scope: `select`/`complete`). */
  readonly reflessEvents: ReadonlySet<unknown>;
  /** Same-repo legacy rows (true in scope and dispatch `ambiguousHistory`; false in foreign-only checks). */
  readonly allowSameRepo: boolean;
  /** Other-repo legacy rows (true in scope and `classifyForeignLegacy`; false in dispatch `ambiguousHistory`). */
  readonly allowOtherRepo: boolean;
  readonly repo?: string | undefined;
  readonly validLocalRef: (label: string) => boolean;
  readonly allowLocalIdentity?: boolean | undefined;
  readonly strictLegacyFields?: boolean | undefined;
  readonly treatUndefinedRefAsAbsent?: boolean | undefined;
  readonly coerceEventString?: boolean | undefined;
};

function validLegacyMetadata(row: Record<string, unknown>): boolean {
  for (const key of Object.keys(row)) if (!LEGACY_FIELDS.has(key)) return false;
  for (const key of LEGACY_STORE_META)
    if (row[key] !== undefined && typeof row[key] !== "string") return false;
  // The old writer stored a count, not a list of blocking findings.
  const findings = row.findings;
  return (
    findings === null ||
    findings === undefined ||
    (typeof findings === "number" && Number.isSafeInteger(findings) && findings >= 0)
  );
}

function repoAllowed(repo: unknown, policy: LegacyRowPolicy): repo is string {
  if (typeof repo !== "string" || strip(repo) === "") return false;
  if (policy.allowSameRepo && policy.allowOtherRepo) return true;
  if (policy.repo === undefined) return false;
  const same = repo === policy.repo;
  return same ? policy.allowSameRepo : policy.allowOtherRepo;
}

function matchesLegacyRef(row: Record<string, unknown>, policy: LegacyRowPolicy): boolean {
  const noRef =
    policy.treatUndefinedRefAsAbsent === true ? row.ref === undefined : !Object.hasOwn(row, "ref");
  if (noRef)
    return (
      policy.reflessEvents.has(row.event) &&
      (policy.allowLocalIdentity === true || !Object.hasOwn(row, "ref_identity"))
    );
  if (typeof row.ref !== "string" || !policy.validLocalRef(row.ref)) return false;
  if (!Object.hasOwn(row, "ref_identity") || row.ref_identity === undefined) return true;
  return (
    policy.allowLocalIdentity === true &&
    sameIdentity(row.ref_identity, {
      version: 1,
      kind: "local",
      namespace: row.repo,
      local_id: row.ref,
    })
  );
}

/** Shared check for unlinked, shadow-free legacy or plain-local history rows. */
export function isPlainLegacyRow(row: Record<string, unknown>, policy: LegacyRowPolicy): boolean {
  const event = policy.coerceEventString === true ? String(row.event) : row.event;
  if (!policy.events.has(event) || !repoAllowed(row.repo, policy)) return false;
  if (
    row.ref_shadow !== undefined ||
    (policy.strictLegacyFields === true && Object.hasOwn(row, "ref_shadow"))
  )
    return false;
  if (hasParentLink(row) || CONTROLS.some((key) => Boolean(row[key]))) return false;
  if (RANGE_FIELDS.some((key) => (row[key] ?? null) !== null)) return false;
  if ((row.linked_issues ?? null) !== null) return false;
  if (policy.strictLegacyFields === true && !validLegacyMetadata(row)) return false;
  return matchesLegacyRef(row, policy);
}

/** The labels that spell the number, leading zeros and all. */
export function numbered(number: string): (label: string) => boolean {
  const spelled = pythonRegex(String.raw`(?<![0-9])0*${number}(?![0-9])`);
  return (label) => spelled.test(label);
}

/** Every string a parsed value holds, at any depth. */
function labelStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(labelStrings);
}

/** Whether the row's ref or identity names the item, or carries `%` (needs Python decoding). */
export function itemNamesRow(
  row: Record<string, unknown>,
  names: (label: string) => boolean,
): boolean | "encoded" {
  const labels = [...labelStrings(row.ref), ...labelStrings(row.ref_identity)];
  if (labels.some((label) => label.includes("%"))) return "encoded";
  return labels.some(names);
}

function spells(value: unknown, names: (label: string) => boolean): boolean {
  if (typeof value === "string") return names(value);
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some((item) => spells(item, names));
}

export type ShorthandSubject = {
  ref: string;
  repo: string;
  identity: Record<string, unknown>;
};

/** Legacy/unverified work rows under the item's `#N` shorthand, for a proven GitHub item. */
export function oldShorthandRows(
  { ref, repo, identity }: ShorthandSubject,
  assets: YamlMap,
  run: unknown,
  otherTurn: (id: unknown) => boolean,
): ((row: Record<string, unknown>) => boolean) | undefined {
  const { authority, item_id: item, repo_path: path } = identity;
  if (
    authority !== "github.com" ||
    typeof item !== "string" ||
    !ITEM_NUMBER.test(item) ||
    ambiguousPath(path) ||
    (cleanRef(ref)?.length ?? 64) >= 64 ||
    preference(assets, "review.legacy_item_refs") !== undefined
  )
    return undefined;
  const oldCheck = (row: Record<string, unknown>): boolean =>
    unverifiedCheck(row, item) && (row.run_id === undefined || otherTurn(row.run_id));
  return (row) =>
    OLD_WORK.has(row.event) &&
    row.repo === repo &&
    row.run_id !== run &&
    ((row.ref === `#${item}` &&
      !Object.hasOwn(row, "ref_identity") &&
      !Object.hasOwn(row, "ref_shadow")) ||
      (identity.kind === "pr" &&
        typeof path === "string" &&
        (oldCheck(row) || unverifiedSelect(row, { repo, path, item })))) &&
    !hasParentLink(row) &&
    !CONTROLS.some((field) => Boolean(row[field])) &&
    (row.blocking ?? false) === false &&
    (row.linked_issues === undefined ||
      (Array.isArray(row.linked_issues) && row.linked_issues.length === 0)) &&
    RANGE_FIELDS.every((field) => (row[field] ?? null) === null);
}

export type SettledSubject = {
  oldRow?: ((row: Record<string, unknown>) => boolean) | undefined;
  names: (label: string) => boolean;
  repo: string;
  aliases?: Aliases | undefined;
};

/** Returns a deferral reason if an old shorthand row is unsettled by a parent link or host cap. */
export function oldRowsSettled(
  { oldRow, names, repo, aliases }: SettledSubject,
  entries: readonly { row: Readonly<Record<string, unknown>> }[],
  assets: YamlMap,
): string | undefined {
  if (oldRow === undefined || !entries.some(({ row }) => oldRow(row))) return undefined;
  const linked = entries.some(
    ({ row }) =>
      hasParentLink(row) &&
      (typeof row.repo !== "string" || aliasRepo(row.repo, aliases ?? new Map()) === repo),
  );
  if (linked) return "a parent link beside an old row";
  // Every round that spells the number, of any repository, bounds Python's possible spend.
  const spend = entries.filter(
    ({ row }) =>
      row.event === "review-round" &&
      [row.ref, row.ref_identity].some((value) => spells(value, names)),
  ).length;
  // Python falls back to 3 for a value such as `5.0`, which reads here as a number: never above 3.
  const written = preference(assets, "review.max_rounds") ?? 3;
  if (typeof written !== "number" || !Number.isInteger(written) || written < 1)
    return "the pull request is at its review cap";
  if (spend >= Math.min(written, 3)) return "the pull request is at its review cap";
  return undefined;
}

export type ItemRelationMatcher = {
  names: (label: string) => boolean;
  elsewhere: (row: Record<string, unknown>) => boolean | "tentative" | undefined;
  oldRow?: ((row: Record<string, unknown>) => boolean) | undefined;
  legacy?: LegacyRowPolicy | undefined;
};

export type RowRelation =
  | "legacy-unrelated"
  | "unrelated"
  | "elsewhere"
  | "elsewhere-advised"
  | "old-shorthand"
  | "related";

/** Classify a row's relation to the current item using the same checks as `dispatch-check`. */
export function rowRelation(
  row: Record<string, unknown>,
  matcher: ItemRelationMatcher,
): RowRelation {
  if (matcher.legacy !== undefined && isPlainLegacyRow(row, matcher.legacy))
    return "legacy-unrelated";
  const named = itemNamesRow(row, matcher.names);
  if (named === "encoded") return "related";
  if (!named) return "unrelated";
  const advised = matcher.elsewhere(row);
  if (advised === false) return "elsewhere";
  if (advised === true) return "elsewhere-advised";
  if (matcher.oldRow?.(row) === true) return "old-shorthand";
  return "related";
}
