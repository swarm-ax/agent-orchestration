// Fail-closed tail-guard predicate for reviewer `select`: delegates to `tail-guard.ts` and adds
// `selectHold`'s own plan-transfer, percent-escape, local-ref, and pure shorthand receipt checks.
import { repoAliases } from "../commands/landing/identity.ts";
import {
  ALWAYS_IRRELEVANT_EVENTS,
  createInvalidates,
  type TailInvalidates,
  type TailRow,
} from "../commands/review/tail-guard.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import type { Item } from "./select-subject.ts";

const SHORTHAND_RECEIPT_EVENTS: ReadonlySet<string> = new Set([
  "select",
  "select-receipt",
  "select-floor",
]);

export type SelectTailTarget = {
  readonly repo: string;
  readonly rawRepo?: string | undefined;
  readonly ref: string;
  readonly assets: YamlMap;
  readonly runIds: readonly string[];
  readonly item?: Item | undefined;
  readonly tip?: string | undefined;
};

function isConfigured(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value instanceof Map) return value.size > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return value.trim() !== "";
  return typeof value !== "object" || Object.keys(value).length > 0;
}

function rowStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(rowStrings);
}

function isPositiveDigits(text: string): boolean {
  if (text.length === 0 || text.charCodeAt(0) < 0x31 || text.charCodeAt(0) > 0x39) return false;
  for (let i = 1; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x30 || c > 0x39) return false;
  }
  return true;
}

/** True iff `id` is the exact unverified shorthand identity `refIdentity(_, "#N")` with no claim. */
function isPureShorthandIdentity(ref: unknown, id: unknown): boolean {
  if (typeof ref !== "string" || !ref.startsWith("#")) return false;
  const digits = ref.slice(1);
  if (!isPositiveDigits(digits) || typeof id !== "object" || id === null || Array.isArray(id))
    return false;
  const obj = id as Record<string, unknown>;
  return (
    Object.keys(obj).length === 5 &&
    obj.version === 1 &&
    obj.kind === "unverified" &&
    obj.item_kind === "unknown" &&
    obj.item_id === digits &&
    obj.claim === ""
  );
}

function selectSpecificInvalidates(row: TailRow, target: SelectTailTarget): boolean {
  const ev = row.event;
  if (typeof ev !== "string" || ALWAYS_IRRELEVANT_EVENTS.has(ev)) return false;
  if (target.tip !== undefined && ev === "implementation" && row.base === target.tip) return true;
  const labels = [...rowStrings(row.ref), ...rowStrings(row.ref_identity)];
  if (labels.some((label) => label.includes("%"))) return true;
  if (target.item !== undefined) {
    if (labels.some(target.item.names)) return true;
    if (target.item.number === undefined) {
      const targetLow = target.ref.toLowerCase();
      if (labels.some((label) => label !== "" && targetLow.includes(label.toLowerCase())))
        return true;
    }
    return false;
  }
  const targetLow = target.ref.toLowerCase();
  return labels.some((label) => label !== "" && label.toLowerCase().includes(targetLow));
}

/** Fail-closed tail predicate for `select`: delegates to `tail-guard.ts` plus `selectHold` checks. */
export function selectInvalidates(target: SelectTailTarget): TailInvalidates {
  const targetRepos = [...new Set([target.repo, target.rawRepo ?? ""].filter((r) => r !== ""))];
  if (targetRepos.length === 0) return () => true;
  const transfers = preference(target.assets, "review.repo_transfers");
  const legacy = preference(target.assets, "review.legacy_item_refs");
  const repoTransfers = isConfigured(transfers)
    ? transfers
    : isConfigured(legacy)
      ? legacy
      : undefined;
  const base = createInvalidates({
    targetRepos,
    aliases: repoAliases(target.assets),
    targetRefs: [target.ref],
    targetNums: target.item?.number === undefined ? [] : [target.item.number],
    targetRunIds: target.runIds,
    repoTransfers,
  });
  return (row: TailRow): boolean => {
    const normalized =
      typeof row.event === "string" &&
      SHORTHAND_RECEIPT_EVENTS.has(row.event) &&
      isPureShorthandIdentity(row.ref, row.ref_identity)
        ? { ...row, ref_identity: undefined }
        : row;
    return base(normalized) || selectSpecificInvalidates(row, target);
  };
}
