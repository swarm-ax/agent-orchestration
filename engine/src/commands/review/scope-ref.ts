// Ref label and identity resolution for `scope`, mirroring `_review_checkout_ref` (orch_forge),
// `_claim`, `_resolve_input`, and `_local_identity` (orch_gate_identity_refs).
import { spawnTextExec } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { stripUrlCredentials } from "../../plan-catalog/ref-credentials.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { forgeRepoIdentity, parseForgeItem } from "../landing/forge-item.ts";
import { fetchRepositories, landingRemoteRepo } from "../landing/forge/remotes.ts";
import { repository } from "../ledger/forge-ref.ts";
import { reviewGit, type Git } from "./refs.ts";
import { Defer } from "./report-text.ts";

type Claim = {
  readonly name: string;
  readonly kind?: "pr" | "issue";
  readonly item: string;
  readonly route?: string;
};

export type ScopeIdentity = Record<string, string | number | Record<string, string>>;

export type ResolvedScopeRef = {
  readonly label: string;
  readonly identity: ScopeIdentity;
  readonly hasClaim: boolean;
  readonly verified: boolean;
  readonly itemId: string;
};

const ITEM = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const ROUTE = pythonRegex(
  String.raw`^/(.+)/(pulls?|pull-requests|issues|merge_requests)/([1-9][0-9]*)(?:/[^?#]*)?\Z`,
  "i",
);
const REPO = pythonRegex(
  String.raw`^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/(?:[A-Za-z0-9_.~-]+/)*[A-Za-z0-9_.~-]+\Z`,
);
const PR_DASH = pythonRegex(String.raw`^PR-[1-9][0-9]*\Z`, "i");
const SAFE_HINT = pythonRegex(String.raw`^[A-Za-z0-9_.~-]+\Z`);
const PATH_PREFIX = pythonRegex(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:[\\/])`);
const HTTP_MANGLED = pythonRegex(String.raw`^https?:-`, "i");

const EMPTY_CLAIM: Claim = { name: "", item: "" };

/** `_claim` for an HTTP(S) URL; rethrows `Defer` from `landingRemoteRepo` on ambiguous URLs. */
function claimUrl(value: string): Claim {
  const colon = value.indexOf(":");
  const scheme = value.slice(0, colon).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return EMPTY_CLAIM;
  const after = value.slice(colon + 1);
  if (!after.startsWith("//")) return EMPTY_CLAIM;
  const ends = ["/", "?", "#"].map((ch) => after.indexOf(ch, 2)).filter((at) => at >= 0);
  const netlocEnd = Math.min(after.length, ...ends);
  const netloc = after.slice(2, netlocEnd);
  const rest = after.slice(netlocEnd);
  const query = rest.indexOf("?");
  const hash = rest.indexOf("#");
  const pathEnd = Math.min(
    rest.length,
    query >= 0 ? query : rest.length,
    hash >= 0 ? hash : rest.length,
  );
  const match = ROUTE.exec(rest.slice(0, pathEnd));
  if (match === null) return EMPTY_CLAIM;
  const rawPath = match[1] ?? "";
  const repoPath = rawPath.endsWith("/-") ? rawPath.slice(0, -2) : rawPath;
  const route = (match[2] ?? "").toLowerCase();
  const item = match[3] ?? "";
  const remote = landingRemoteRepo(`${scheme}://${netloc}/${repoPath}`);
  const repo = remote === null ? null : repository(remote);
  if (repo === null) return EMPTY_CLAIM;
  return { name: repo, kind: route === "issues" ? "issue" : "pr", item, route };
}

/** `orch_gate_identity_refs._claim` on an already-stripped ref value. */
function scopeClaim(value: string): Claim | undefined {
  if (value.includes("://")) return claimUrl(value);
  const short = SHORT.exec(value);
  if (short !== null) {
    return {
      name: "",
      ...(value.slice(0, 2).toLowerCase() === "pr" ? { kind: "pr" as const } : {}),
      item: short[1] ?? "",
    };
  }
  const hash = value.lastIndexOf("#");
  if (hash >= 0) {
    const repo = value.slice(0, hash);
    const item = value.slice(hash + 1);
    if (repo !== "" && ITEM.test(item)) {
      return { name: repo.endsWith(".git") ? repo.slice(0, -4) : repo, item };
    }
    return EMPTY_CLAIM;
  }
  return HTTP_MANGLED.test(value) ? EMPTY_CLAIM : undefined;
}

/** `orch_gate_identity_refs._qualified`: includes `:` in host per Python. */
function qualifiedRepo(name: string): string | null {
  const slash = name.indexOf("/");
  if (slash < 0) return null;
  const host = name.slice(0, slash);
  const path = name.slice(slash + 1);
  if (!path.includes("/") || !(host.includes(".") || host.includes(":") || host === "localhost")) {
    return null;
  }
  return repository(`${host.toLowerCase()}/${path}`);
}

/** `orch_gate_identity_refs._local_identity`. */
function localIdentity(namespace: string, value: string): ScopeIdentity {
  let localId = value;
  if (PATH_PREFIX.test(value)) {
    let end = value.length;
    while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end--;
    const trimmed = value.slice(0, end);
    const sep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
    localId = trimmed.slice(sep + 1);
  }
  return { version: 1, kind: "local", namespace, local_id: localId };
}

function unverifiedIdentity(claim: string, item: string, kind: string): ScopeIdentity {
  return { version: 1, kind: "unverified", item_kind: kind, item_id: item, claim };
}

function matchRemote(
  name: string,
  full: string | null,
  fetched: ReadonlySet<string>,
): string | undefined {
  const candidates = new Set<string>();
  for (const remote of fetched) {
    const repo = repository(remote);
    if (repo === null) continue;
    const path = repo.slice(repo.indexOf("/") + 1);
    const label = repo.startsWith("github.com/") ? name.toLowerCase() : name;
    if (full === repo || (full === null && (label === repo || label === path))) {
      candidates.add(repo);
    }
  }
  const [match] = candidates;
  return candidates.size === 1 ? match : undefined;
}

/** `orch_gate_identity_refs._resolve_input` for `scope` (always explicit checkout). */
function resolveInputIdentity(
  value: string,
  claim: Claim | undefined,
  namespace: string,
  fetched: ReadonlySet<string>,
): { identity: ScopeIdentity; verified: boolean; itemId: string } {
  if (claim === undefined) {
    return { identity: localIdentity(namespace, value), verified: true, itemId: "" };
  }
  if (PR_DASH.test(value)) {
    return {
      identity: { ...localIdentity(namespace, value), external: "unverified" },
      verified: false,
      itemId: claim.item,
    };
  }
  const { name, kind, item, route } = claim;
  if (!name.includes("/")) {
    return {
      identity: unverifiedIdentity(SAFE_HINT.test(name) ? name : "", item, kind ?? "unknown"),
      verified: false,
      itemId: item,
    };
  }
  const full = value.includes("://") ? name : qualifiedRepo(name);
  const match = matchRemote(name, full, fetched);
  if (match !== undefined) {
    const slash = match.indexOf("/");
    const proof: Record<string, string> =
      route === undefined ? { fetch: match } : { fetch: match, route };
    return {
      identity: {
        version: 1,
        authority: match.slice(0, slash),
        repo_path: match.slice(slash + 1),
        kind: kind ?? (match.startsWith("github.com/") ? "pr" : "unknown"),
        item_id: item,
        proof,
      },
      verified: true,
      itemId: item,
    };
  }
  return {
    identity: unverifiedIdentity(REPO.test(name) ? name : "", item, kind ?? "unknown"),
    verified: false,
    itemId: item,
  };
}

/** True when `scope` needs the checkout's fetch remotes to file or verify `raw`. */
function needsScopeRemotes(raw: string): boolean {
  const value = strip(raw);
  if (parseForgeItem(value) !== undefined) return true;
  const parsed = scopeClaim(value);
  return parsed !== undefined && parsed.name.includes("/");
}

/** Read fetch remotes via `git`; rethrows `Defer` from `landingRemoteRepo` on ambiguous URLs. */
function fetchScopeRemotes(git: Git): Set<string> {
  const listed = git(["remote"]);
  if (listed.code !== 0) return new Set();
  return new Set(fetchRepositories(git, [listed.text]).map(([, repo]) => repo));
}

/** Compute filed ledger label (`_review_checkout_ref`) and `ref_identity` for `scope --ref`. */
function resolveScopeRef(
  repo: string,
  raw: string,
  fetched: ReadonlySet<string>,
): ResolvedScopeRef {
  let value = strip(raw);
  if (value.includes("://")) {
    if (pythonRegex(String.raw`[^\x20-\x7e]`).test(value)) throw new Defer("ambiguous URL ref");
    try {
      value = strip(stripUrlCredentials(value));
    } catch {
      throw new Defer("ambiguous URL ref");
    }
  }
  const item = parseForgeItem(value);
  const label =
    item !== undefined && fetched.has(forgeRepoIdentity(item.repo))
      ? value
      : (cleanRef(value) ?? "item");
  const parsed = scopeClaim(value);
  const { identity, verified, itemId } = resolveInputIdentity(value, parsed, repo, fetched);
  return { label, identity, hasClaim: parsed !== undefined, verified, itemId };
}

/** Read `raw` for `scope`, returning `undefined` when an ambiguous URL remote must defer. */
export function resolveScopeInput(
  repo: string,
  raw: string,
  where: { cwd: string; env: Readonly<Record<string, string | undefined>> },
  git?: Git,
): ResolvedScopeRef | undefined {
  try {
    const fetched = needsScopeRemotes(raw)
      ? fetchScopeRemotes(
          git ??
            reviewGit(spawnTextExec, {
              cwd: where.cwd,
              env: { ...where.env, GIT_OPTIONAL_LOCKS: "0" },
              keepEnv: ["GIT_*"],
            }),
        )
      : new Set<string>();
    return resolveScopeRef(repo, raw, fetched);
  } catch (cause) {
    if (cause instanceof Defer) return undefined;
    throw cause;
  }
}

/** True when `raw` has leading/trailing Python whitespace (used to guard repeat checks). */
export const hasOuterSpace = (raw: string): boolean => strip(raw) !== raw;

function samePlainObject(actual: unknown, expected: Record<string, string>): boolean {
  if (!(actual instanceof Map)) return false;
  const entries = Object.entries(expected);
  return actual.size === entries.length && entries.every(([k, v]) => actual.get(k) === v);
}

/** Exact equality between a decoded JSON `Map` and a `ScopeIdentity` object. */
export function sameIdentity(actual: unknown, expected: ScopeIdentity): boolean {
  if (!(actual instanceof Map)) return false;
  const entries = Object.entries(expected);
  if (actual.size !== entries.length) return false;
  return entries.every(([key, value]) =>
    typeof value === "object" ? samePlainObject(actual.get(key), value) : actual.get(key) === value,
  );
}
