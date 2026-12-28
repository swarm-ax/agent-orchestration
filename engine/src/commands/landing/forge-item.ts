// `orch_forge.ForgeItem`: a canonical forge item `HOST/REPO-PATH#ITEM`.
import { pythonRegex } from "../../parity/regex.ts";

const PART = String.raw`[A-Za-z0-9_.~-]+`;
export const REPO = String.raw`[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/${PART}(?:/${PART})*`;
// Group 1 is the repository and group 2 the item, as `(?P<repo>...)#(?P<item>...)` in Python.
const ITEM = pythonRegex(String.raw`^(${REPO})#([A-Za-z0-9][A-Za-z0-9_.:-]*)\Z`);

export type ForgeItem = { readonly repo: string; readonly itemId: string };

/** `ForgeItem.parse`. */
export function parseForgeItem(ref: string): ForgeItem | undefined {
  const match = ITEM.exec(ref);
  return match ? { repo: match[1] ?? "", itemId: match[2] ?? "" } : undefined;
}

export const forgeRef = (item: ForgeItem): string => `${item.repo}#${item.itemId}`;

/** `_forge_repo_identity`: a GitHub repository in lower case, any other as it is. */
export const forgeRepoIdentity = (repo: string): string =>
  repo.startsWith("github.com/") ? repo.toLowerCase() : repo;

/** `_policy_forge_repo(repo, default_port)`: the host lowercased, its default port and `.git` dropped, GitHub folded. */
export function policyForgeRepo(repo: string, defaultPort: string): string {
  const slash = repo.indexOf("/");
  const host = (slash < 0 ? repo : repo.slice(0, slash)).toLowerCase();
  const path = slash < 0 ? "" : repo.slice(slash + 1);
  const colon = host.indexOf(":");
  let start = colon + 1;
  while (host[start] === "0") start++;
  // `port.lstrip("0") == default_port`; a host without a port keeps its name.
  const name = colon >= 0 && host.slice(start) === defaultPort ? host.slice(0, colon) : host;
  return forgeRepoIdentity(`${name}/${path.endsWith(".git") ? path.slice(0, -4) : path}`);
}

/** `ForgeItem.policy_key` as one comparable string (neither part contains `#`). */
export const policyKey = (item: ForgeItem): string =>
  `${policyForgeRepo(item.repo, "443")}#${item.itemId}`;

const WEB_ITEM = pythonRegex(
  String.raw`^(https?)://([A-Za-z0-9.-]+(?::[0-9]+)?(?:/[A-Za-z0-9_.~-]+)+?)(?:/-)?` +
    String.raw`/(?:pull|pulls|pull-requests|merge_requests|issues)/([1-9][0-9]*)` +
    String.raw`(?:/(?:files|commits|changes|diffs|checks|conversation|overview)(?:/[a-fA-F0-9]+)?)?` +
    String.raw`/?(?:[?#]\S*)?\Z`,
  "i",
);

/**
 * What a web item URL says about `item`, read from its `OWNER/REPO/ROUTE/NUMBER` segments: this
 * item's own page, another repository's same number, or another number. Undefined when unreadable.
 */
export function webClaim(label: string, item: ForgeItem): "own" | "foreign" | "other" | undefined {
  const [, scheme, repo, number] = WEB_ITEM.exec(label) ?? [];
  if (scheme === undefined || repo === undefined || number === undefined) return undefined;
  if (repo.split("/").some((part) => part === "." || part === "..")) return undefined;
  if (number !== item.itemId) return "other";
  const port = scheme.toLowerCase() === "https" ? "443" : "80";
  const own = policyForgeRepo(item.repo, "443").toLowerCase();
  return policyForgeRepo(repo, port).toLowerCase() === own ? "own" : "foreign";
}
