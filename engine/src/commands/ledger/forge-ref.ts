// A `--ref` that names a forge item: `_clean_ref`, `_claim` and `_resolve_input` for the spellings
// whose answer the port models exactly. Every other spelling is left to the caller.
import { pythonRegex } from "../../parity/regex.ts";
import { forgeRepoIdentity } from "../landing/forge-item.ts";
import { fetchRepositories } from "../landing/forge/remotes.ts";
import { git, type Where } from "./log-repo.ts";

/** `[HOST/]OWNER/REPO#N`: no port, `~`, empty, `.` or `..` segment, and a numeric item. */
const SHORT = pythonRegex(
  String.raw`^([A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9._-]+)+)#([1-9][0-9]{0,8})\Z`,
);
/** A pull request or issue URL the CLI keeps as typed: nothing to strip, so no advisory. */
const URL = pythonRegex(
  String.raw`^https://(github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+)/(pull|issues)/([1-9][0-9]{0,8})\Z`,
);
const DOTS = pythonRegex(String.raw`(?:^|/)\.\.?(?:/|\Z)`);
const REPO = pythonRegex(
  String.raw`^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/(?:[A-Za-z0-9_.~-]+/)*[A-Za-z0-9_.~-]+\Z`,
);
const UNCLEAN = pythonRegex(String.raw`[^A-Za-z0-9._#:-]+`, "g");
const PORT = pythonRegex(String.raw`^[0-9]{1,5}\Z`);

export type ForgeRef = {
  ref: string;
  /** The repository as `_claim` spells it. */
  name: string;
  item: string;
  /** `pull` or `issues`, for a URL. */
  route?: string;
};

const EDGES = pythonRegex(String.raw`^-+|-+$`, "g");

/** `_clean_ref` of a spelling that is no filesystem path: edge dashes go before the cut. */
export const cleanLabel = (ref: string): string =>
  ref.replaceAll(UNCLEAN, "-").replaceAll(EDGES, "").slice(0, 64);

/** `_repository`: the repository a name or a fetch URL identifies, or null. */
export function repository(repo: string): string | null {
  if (!REPO.test(repo) || DOTS.test(repo)) return null;
  const host = repo.slice(0, repo.indexOf("/"));
  const colon = host.indexOf(":");
  const port = colon < 0 ? "" : host.slice(colon + 1);
  if (port !== "" && (!PORT.test(port) || Number(port) === 0 || Number(port) > 65535)) return null;
  return forgeRepoIdentity(repo);
}

export function forgeRef(ref: string): ForgeRef | undefined {
  const url = URL.exec(ref);
  if (url !== null) {
    const [, path = "", route = "", item = ""] = url;
    // `_landing_remote_repo` drops `.git`, and `_claim` drops a URL's trailing `/-` (GitLab's
    // route marker): neither is worth modelling.
    const odd = path.endsWith(".git") || path.endsWith("/-") || DOTS.test(path);
    const name = odd ? null : repository(path);
    return name === null ? undefined : { ref, name, item, route };
  }
  const short = SHORT.exec(ref);
  if (short === null) return undefined;
  const [, path = "", item = ""] = short;
  if (DOTS.test(path) || path.endsWith("/-")) return undefined;
  return { ref, name: path.endsWith(".git") ? path.slice(0, -4) : path, item };
}

/** `_qualified`: `HOST/OWNER/REPO` with the host lowercased, or null. */
function qualified(name: string): string | null {
  const slash = name.indexOf("/");
  const host = name.slice(0, slash);
  const path = name.slice(slash + 1);
  if (!path.includes("/") || !(host.includes(".") || host === "localhost")) return null;
  return repository(`${host.toLowerCase()}/${path}`);
}

/** The repositories the fetch remotes of the current checkout name, as `Change.remotes` reads them. */
export function fetchedRepositories(where: Where): Set<string> {
  const listed = git(where, ["remote"]);
  if (listed.code !== 0) return new Set();
  const found = fetchRepositories((args) => git(where, args), [listed.stdout]);
  return new Set(found.map(([, repo]) => repo));
}

/**
 * `_resolve_input` over `fetched`, the repositories of the checkout. Python reads no remotes for an
 * unqualified `OWNER/REPO#N` when `--repo` names the project (`named`).
 */
export function forgeIdentity(
  forge: ForgeRef,
  fetched: ReadonlySet<string>,
  named: boolean,
): Record<string, unknown> {
  const { name, item, route } = forge;
  const full = route === undefined ? qualified(name) : name;
  const candidates = new Set<string>();
  // scriptc cannot iterate a union of a Set and an untyped empty array.
  if (!named || full !== null) {
    for (const remote of fetched) {
      const repo = repository(remote);
      if (repo === null) continue;
      const label = repo.startsWith("github.com/") ? name.toLowerCase() : name;
      const path = repo.slice(repo.indexOf("/") + 1);
      if (full === repo || (full === null && (label === repo || label === path)))
        candidates.add(repo);
    }
  }
  const kind = route === "issues" ? "issue" : route === undefined ? undefined : "pr";
  const [match] = candidates;
  if (match !== undefined && candidates.size === 1) {
    const slash = match.indexOf("/");
    return {
      version: 1,
      authority: match.slice(0, slash),
      repo_path: match.slice(slash + 1),
      kind: kind ?? (match.startsWith("github.com/") ? "pr" : "unknown"),
      item_id: item,
      proof: route === undefined ? { fetch: match } : { fetch: match, route },
    };
  }
  return {
    version: 1,
    kind: "unverified",
    item_kind: kind ?? "unknown",
    item_id: item,
    claim: REPO.test(name) ? name : "",
  };
}
