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

// The repository of a web item URL, split at the last route as Python does. A user name or an
// escape leaves the label unmatched.
const WEB = pythonRegex(
  String.raw`^https?://([A-Za-z0-9.-]+(?::[0-9]+)?(?:/[A-Za-z0-9_.~-]+)+)` +
    String.raw`/(?:pull|pulls|pull-requests|merge_requests|issues)/[1-9][0-9]*` +
    String.raw`(?:/[^?#\s]*)?(?:[?#]\S*)?\Z`,
  "i",
);
function elsewhere(label: string, item: ForgeItem): boolean {
  const found = WEB.exec(label)?.[1];
  if (found === undefined) return false;
  const path = found.endsWith("/-") ? found.slice(0, -2) : found;
  if (path.split("/").some((part) => part === "." || part === "..")) return false;
  const port = label.toLowerCase().startsWith("https:") ? "443" : "80";
  const own = policyForgeRepo(item.repo, "443").toLowerCase();
  return policyForgeRepo(path, port).toLowerCase() !== own;
}

/**
 * Whether a URL label names the item: false for another repository's URL, undefined to read it on.
 * A row with a stored identity (`stored`) is read from that identity, not from its label.
 */
export function urlNames(label: string, item: ForgeItem, stored = false): boolean | undefined {
  if (stored || !label.includes("://")) return undefined;
  if (elsewhere(label, item)) return false;
  const bare = label.split("?")[0]?.split("#")[0] ?? "";
  return bare.split("/").includes(item.itemId) ? true : undefined;
}
