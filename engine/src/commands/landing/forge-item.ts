// `orch_forge.ForgeItem`: a canonical forge item `HOST/REPO-PATH#ITEM`.
import { pythonRegex } from "../../parity/regex.ts";

const PART = String.raw`[A-Za-z0-9_.~-]+`;
const REPO = String.raw`[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/${PART}(?:/${PART})*`;
// Group 1 is the repository and group 2 the item, as `(?P<repo>...)#(?P<item>...)` in Python.
const ITEM = pythonRegex(String.raw`^(${REPO})#([A-Za-z0-9][A-Za-z0-9_.:-]*)\Z`);
const PORT_443 = pythonRegex(String.raw`^0*443\Z`);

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

/** `_policy_forge_repo(repo, "443")`: the host lowercased, port 443 and `.git` dropped, GitHub folded. */
function policyRepo(repo: string): string {
  const slash = repo.indexOf("/");
  const host = (slash < 0 ? repo : repo.slice(0, slash)).toLowerCase();
  const path = slash < 0 ? "" : repo.slice(slash + 1);
  const colon = host.indexOf(":");
  const port = colon < 0 ? "" : host.slice(colon + 1);
  const name = PORT_443.test(port) ? host.slice(0, colon) : host;
  return forgeRepoIdentity(`${name}/${path.endsWith(".git") ? path.slice(0, -4) : path}`);
}

/** `ForgeItem.policy_key` as one comparable string (neither part contains `#`). */
export const policyKey = (item: ForgeItem): string => `${policyRepo(item.repo)}#${item.itemId}`;
