import { preference } from "../../core/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { isMap, type Row } from "../review/projection.ts";
import { reviewReport } from "../review/review-identity.ts";
import { reviewPointer } from "../review/reviewed-range.ts";
import { forgeRef, parseForgeItem, policyKey, type ForgeItem } from "./forge-item.ts";
import { legacyPrUrlKey } from "./forge/ref-key.ts";
import { aliasRepo, validRepoName, type Aliases } from "./identity.ts";
import { validPolicyRef } from "./review-exceptions.ts";

export { parseForgeItem, aliasRepo, policyKey, type Aliases };
const short = pythonRegex(String.raw`^(?:#|pr[-_ #]+)([1-9][0-9]*)\Z`, "i");
const decimal = pythonRegex(String.raw`^[0-9]+\Z`);
const separators = pythonRegex("[^a-z0-9]+");
const printable = (v: unknown): v is string =>
  typeof v === "string" &&
  Array.from(v).every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) < 127);

// The two admissible policy scopes (possible and unscoped), keyed as _legacy_policy_key.
export function legacyLabel(item: ForgeItem, ref: unknown): string | null {
  if (!printable(ref) || !validPolicyRef(ref) || ref === forgeRef(item)) return null;
  const url = legacyPrUrlKey(ref);
  const host = item.repo.split("/")[0] ?? "";
  const slash = ref.indexOf("/");
  const hosted = slash >= 0 && ref.slice(0, slash).toLowerCase() === host;
  const qualified =
    slash >= 0 ? parseForgeItem(hosted ? host + ref.slice(slash) : host + "/" + ref) : undefined;
  const parsed = qualified ?? parseForgeItem(ref);
  const key = url ?? (parsed && policyKey(parsed));
  if (key !== undefined && key.toLowerCase() !== policyKey(item).toLowerCase()) return null;
  if (url !== null) return "url:" + url;
  if (qualified && !ref.slice(0, slash).includes(":")) return ref;
  return flatLabel(item, ref);
}

function flatLabel(item: ForgeItem, ref: string): string | null {
  const num = short.exec(ref)?.[1];
  if (num !== undefined && decimal.test(item.itemId) && num !== item.itemId) return null;
  const label = (cleanRef(ref) ?? "").toLowerCase().split(separators).filter(Boolean).join("-");
  return label && label !== "current-task" ? label : null;
}

export function legacyItemRefs(
  value: unknown,
): { item: ForgeItem; row: { repo: string; ref: string } }[] | null {
  if (!(value instanceof Map)) return null;
  const owners = [];
  const targets = new Set<string>();
  const labels = new Set<string>();
  for (const target of value.keys()) {
    const row: unknown = value.get(target);
    const item = typeof target === "string" ? parseForgeItem(target) : undefined;
    if (!item || targets.has(policyKey(item)) || !(row instanceof Map) || row.size !== 2)
      return null;
    const repo: unknown = row.get("repo"),
      ref: unknown = row.get("ref");
    if (!printable(repo) || !validRepoName(repo) || typeof ref !== "string") return null;
    const label = legacyLabel(item, ref);
    if (label === null || labels.has(label)) return null;
    labels.add(label);
    targets.add(policyKey(item));
    owners.push({ item, row: { repo, ref } });
  }
  return owners;
}

const kinds = new Set<unknown>([undefined, "", "unknown", "pr", "issue"]);
const external = new Set(["version", "kind", "item_id", "item_kind", "claim"]);
const local = new Set(["version", "kind", "namespace", "local_id", "external"]);
export function legacyIdentity(row: Row, item: ForgeItem, aliases: Aliases): boolean {
  if (!Object.hasOwn(row, "ref_identity")) return true;
  const id = row.ref_identity;
  if (!isMap(id) || id.version !== 1) return false;
  if (id.kind === "local") return localIdentity(id, row, aliases);
  return externalIdentity(id, item);
}
function localIdentity(id: Row, row: Row, aliases: Aliases): boolean {
  return (
    id.external === "unverified" &&
    Object.keys(id).every((k) => local.has(k)) &&
    (id.namespace === undefined ||
      (printable(id.namespace) &&
        aliasRepo(id.namespace, aliases) === aliasRepo(row.repo, aliases))) &&
    (id.local_id === undefined ||
      (printable(id.local_id) && cleanRef(id.local_id) === cleanRef(String(row.ref))))
  );
}
function externalIdentity(id: Row, item: ForgeItem): boolean {
  return (
    id.kind === "unverified" &&
    Object.keys(id).every((k) => external.has(k)) &&
    (id.item_id === "" || id.item_id === item.itemId) &&
    (id.claim === undefined || (printable(id.claim) && compatibleClaim(id.claim, item))) &&
    kinds.has(id.item_kind)
  );
}

export function legacyEvidence(row: Row): boolean {
  return (
    Array.isArray(row.evidence) &&
    row.evidence.every(reviewPointer) &&
    (row.report === undefined || row.report === null || reviewReport(row.report)) &&
    (row.evidence.length > 0 || reviewReport(row.report))
  );
}

function compatibleClaim(claim: string, item: ForgeItem): boolean {
  if (!claim.includes("/")) return true;
  const ref = claim + "#" + item.itemId;
  return ref === forgeRef(item) || legacyLabel(item, ref) !== null;
}

/** `_has_scoped_legacy_item_refs`. */
export function scopedLegacyRefs(raw: Parameters<typeof preference>[0]): boolean {
  const scopes = raw.get("harnesses");
  if (!(scopes instanceof Map)) return false;
  return [...scopes.values()].some(
    (scope) => scope instanceof Map && preference(scope, "review.legacy_item_refs") !== undefined,
  );
}
