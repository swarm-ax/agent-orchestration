// Validate every owner before looking up the landing target. Policy keys erase
// .git and default ports, so equality of those keys cannot validate a spelling.
import { preference } from "../../core/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { Defer } from "../review/report-text.ts";
import { policyKey, type ForgeItem } from "./forge-item.ts";
import { legacyItemRefs } from "./legacy-item-refs.ts";
import type { LegacyOwner } from "./ports.ts";

const authority = pythonRegex(String.raw`^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\Z`);
const flatRoute = pythonRegex("-(pull-requests|pulls?|merge_requests|issues)-[0-9]+", "i");
const leadingZero = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?0[0-9]*\Z`, "i");

function supportedTarget(item: ForgeItem): boolean {
  const [host = "", ...path] = item.repo.split("/");
  return (
    authority.test(host) &&
    !host.includes("..") &&
    (host.includes(".") || host === "localhost") &&
    path.length >= 2 &&
    !path.some((part) => part === "." || part === "..") &&
    !item.repo.endsWith(".git") &&
    !leadingZero.test(item.itemId)
  );
}

function supportedOwner(item: ForgeItem, ref: string): boolean {
  const key = policyKey(item);
  const hash = key.indexOf("#");
  const repo = key.slice(0, hash);
  if (ref.includes("://")) {
    const route = repo.toLowerCase().split("/");
    if (
      route.some((part) =>
        ["pull", "pulls", "issues", "pull-requests", "merge_requests"].includes(part),
      )
    )
      return false;
    return ["https", "http"].some(
      (scheme) => ref === scheme + "://" + repo + "/pull/" + item.itemId,
    );
  }
  // Host-qualified spellings are either canonical, conflicting, or need
  // Python's port-sensitive comparison. Admit only the exact hostless path.
  if (ref.includes("/")) {
    const path = key.slice(key.indexOf("/") + 1);
    const prefix = ref.split("/")[0] ?? "";
    if (ref.split("/").length > 2 && (prefix.includes(".") || prefix === "localhost")) return false;
    return ref === path;
  }
  if (flatRoute.test(ref) || leadingZero.test(ref)) return false;
  const index = ref.lastIndexOf("#");
  if (index < 0) return true;
  const prefix = ref.slice(0, index);
  return !prefix.includes(".") && ref.slice(index + 1) === item.itemId;
}

export function validatedOwners(assets: Parameters<typeof preference>[0]): readonly LegacyOwner[] {
  const value = preference(assets, "review.legacy_item_refs");
  if (value === undefined) return [];
  const owners = legacyItemRefs(value);
  if (!owners) throw new Defer("invalid legacy item map");
  const hostless = new Map<string, boolean>();
  for (const { item, row } of owners) {
    if (!supportedTarget(item) || !supportedOwner(item, row.ref))
      throw new Defer("legacy owner scope");
    if (row.ref.includes("/") && !row.ref.includes("://")) {
      const folded = row.ref.toLowerCase();
      const isGh = policyKey(item).startsWith("github.com/");
      const prevIsGh = hostless.get(folded);
      if (prevIsGh !== undefined && (prevIsGh || isGh)) throw new Defer("duplicate legacy path");
      hostless.set(folded, isGh);
    }
  }
  return owners;
}
