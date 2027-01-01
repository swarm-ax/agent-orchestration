// Ref label and identity resolution for `scope` (orch_forge + orch_gate_identity_refs).
import { spawnTextExec } from "../../core/entry.ts";
import { splitLines, strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { stripUrlCredentials } from "../../plan-catalog/ref-credentials.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { forgeRepoIdentity, parseForgeItem } from "../landing/forge-item.ts";
import { landingRemoteRepo } from "../landing/forge/remotes.ts";
import { repository } from "../ledger/forge-ref.ts";
import { reviewGit, type Git } from "./refs.ts";
import { Defer } from "./report-text.ts";

export { reviewGit, type Git };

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
  readonly project: string;
  readonly claimName: string;
  readonly kind?: "pr" | "issue" | undefined;
  readonly fetched: readonly string[];
};

const rx = pythonRegex;
const ITEM = rx(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const DIGITS = rx(String.raw`\A[0-9]+\Z`);
export const POS_INT = rx(String.raw`\A[1-9][0-9]*\Z`);
const SHORT = rx(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const URL_PARTS = rx(String.raw`^(https?)://([^/?#]+)(/[^?#]*)?`, "i");
const ROUTE = rx(
  String.raw`^/(.+)/(pulls?|pull-requests|issues|merge_requests)/([1-9][0-9]*)(?:/[^?#]*)?\Z`,
  "i",
);
const REPO = rx(
  String.raw`^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/(?:[A-Za-z0-9_.~-]+/)*[A-Za-z0-9_.~-]+\Z`,
);
export const PR_DASH = rx(String.raw`^PR-[1-9][0-9]*\Z`, "i");
const SAFE_HINT = rx(String.raw`^[A-Za-z0-9_.~-]+\Z`);
const PATH_PREFIX = rx(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:[\\/])`);
const HTTP_MANGLED = rx(String.raw`^https?:-`, "i");
const SHELL_SAFE = rx(String.raw`\A[\w@%+=:,./-]+\Z`);
const NON_PRINT = rx(String.raw`[^\x20-\x7e]`);
const EMPTY_CLAIM: Claim = { name: "", item: "" };

/** Python `shlex.quote` for ASCII-safe tokens (single-quoted otherwise). */
export const shQuote = (v: string): string =>
  v === "" ? "''" : SHELL_SAFE.test(v) ? v : `'${v.replaceAll("'", `'"'"'`)}'`;

/** Python `orch_gate_identity_sources.token` numeric normalization (`012` -> `12`). */
export function normItem(value: string): string {
  if (!DIGITS.test(value)) return value;
  let i = 0;
  while (i < value.length && value[i] === "0") i++;
  return value.slice(i) || "0";
}

/** Python 3.12+ `_landing_remote_repo`: signed ports like `+443` fail `urlsplit.port`. */
function scopeRemoteRepo(url: string): string | null {
  try {
    return landingRemoteRepo(url);
  } catch (cause) {
    if (cause instanceof Defer && cause.message.startsWith("Python before 3.12")) return null;
    throw cause;
  }
}

function claimUrl(value: string): Claim {
  const parts = URL_PARTS.exec(value);
  const match = parts === null ? null : ROUTE.exec(parts[3] ?? "");
  if (parts === null || match === null) return EMPTY_CLAIM;
  const rawPath = match[1] ?? "";
  const repoPath = rawPath.endsWith("/-") ? rawPath.slice(0, -2) : rawPath;
  const route = (match[2] ?? "").toLowerCase();
  const remote = scopeRemoteRepo(
    `${(parts[1] ?? "").toLowerCase()}://${parts[2] ?? ""}/${repoPath}`,
  );
  const repo = remote === null ? null : repository(remote);
  return repo === null
    ? EMPTY_CLAIM
    : { name: repo, kind: route === "issues" ? "issue" : "pr", item: match[3] ?? "", route };
}

function scopeClaim(value: string): Claim | undefined {
  if (value.includes("://")) return claimUrl(value);
  const short = SHORT.exec(value);
  if (short !== null)
    return {
      name: "",
      ...(value.slice(0, 2).toLowerCase() === "pr" ? { kind: "pr" as const } : {}),
      item: short[1] ?? "",
    };
  const hash = value.lastIndexOf("#");
  if (hash < 0) return HTTP_MANGLED.test(value) ? EMPTY_CLAIM : undefined;
  const [repo, item] = [value.slice(0, hash), value.slice(hash + 1)];
  return repo === "" || !ITEM.test(item)
    ? EMPTY_CLAIM
    : { name: repo.endsWith(".git") ? repo.slice(0, -4) : repo, item };
}

function qualifiedRepo(name: string): string | null {
  const slash = name.indexOf("/");
  if (slash < 0) return null;
  const [host, path] = [name.slice(0, slash), name.slice(slash + 1)];
  return path.includes("/") && (host.includes(".") || host.includes(":") || host === "localhost")
    ? repository(`${host.toLowerCase()}/${path}`)
    : null;
}

function localIdentity(namespace: string, value: string): ScopeIdentity {
  let localId = value;
  if (PATH_PREFIX.test(value)) {
    let end = value.length;
    while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end--;
    const t = value.slice(0, end);
    localId = t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1);
  }
  return { version: 1, kind: "local", namespace, local_id: localId };
}

const unverified = (claim: string, item: string, kind: string): ScopeIdentity => ({
  version: 1,
  kind: "unverified",
  item_kind: kind,
  item_id: item,
  claim,
});

function matchRemote(name: string, full: string | null, fetched: ReadonlySet<string>) {
  const found = new Set<string>();
  for (const remote of fetched) {
    const repo = repository(remote);
    if (repo === null) continue;
    const label = repo.startsWith("github.com/") ? name.toLowerCase() : name;
    if (
      full === repo ||
      (full === null && (label === repo || label === repo.slice(repo.indexOf("/") + 1)))
    )
      found.add(repo);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

function resolveInputIdentity(
  value: string,
  claim: Claim | undefined,
  ns: string,
  fetched: ReadonlySet<string>,
) {
  const miss = (identity: ScopeIdentity, itemId: string) => ({ identity, verified: false, itemId });
  if (claim === undefined)
    return { identity: localIdentity(ns, value), verified: true, itemId: "" };
  if (PR_DASH.test(value))
    return miss({ ...localIdentity(ns, value), external: "unverified" }, claim.item);
  const { name, kind, item, route } = claim;
  if (!name.includes("/"))
    return miss(unverified(SAFE_HINT.test(name) ? name : "", item, kind ?? "unknown"), item);
  const match = matchRemote(name, value.includes("://") ? name : qualifiedRepo(name), fetched);
  if (match === undefined)
    return miss(unverified(REPO.test(name) ? name : "", item, kind ?? "unknown"), item);
  const slash = match.indexOf("/");
  const identity: ScopeIdentity = {
    version: 1,
    authority: match.slice(0, slash),
    repo_path: match.slice(slash + 1),
    kind: kind ?? (match.startsWith("github.com/") ? "pr" : "unknown"),
    item_id: item,
    proof: route === undefined ? { fetch: match } : { fetch: match, route },
  };
  return { identity, verified: true, itemId: item };
}

function fetchScopeRemotes(git: Git): Set<string> {
  const listed = git(["remote"]);
  const found = new Set<string>();
  if (listed.code !== 0) return found;
  for (const name of splitLines(listed.text)) {
    const read = git(["remote", "get-url", "--", name]);
    const actual = read.code === 0 ? scopeRemoteRepo(strip(read.text)) : null;
    if (actual !== null) found.add(forgeRepoIdentity(actual));
  }
  return found;
}

function resolveScopeRef(
  repo: string,
  raw: string,
  fetched: ReadonlySet<string>,
): ResolvedScopeRef {
  let value = strip(raw);
  if (value.includes("://")) {
    if (NON_PRINT.test(value)) throw new Defer("ambiguous URL ref");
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
  const res = resolveInputIdentity(value, parsed, repo, fetched);
  const [claimName, kind] = [parsed?.name ?? "", parsed?.kind];
  return {
    label,
    ...res,
    hasClaim: parsed !== undefined,
    project: repo,
    claimName,
    kind,
    fetched: [...fetched].sort(),
  };
}

/** Read `raw` for `scope`, returning `undefined` when an ambiguous URL remote must defer. */
export function resolveScopeInput(
  repo: string,
  raw: string,
  where: { cwd: string; env: Readonly<Record<string, string | undefined>> },
  git?: Git,
  readRemotes = false,
): ResolvedScopeRef | undefined {
  try {
    const val = strip(raw);
    if (val !== raw) return undefined;
    const isItem = parseForgeItem(val) !== undefined;
    const parsed = isItem ? undefined : scopeClaim(val);
    const need = isItem || (parsed !== undefined && (readRemotes || parsed.name.includes("/")));
    const env = { ...where.env, GIT_OPTIONAL_LOCKS: "0" };
    const fetched = need
      ? fetchScopeRemotes(
          git ?? reviewGit(spawnTextExec, { cwd: where.cwd, env, keepEnv: ["GIT_*"] }),
        )
      : new Set<string>();
    return resolveScopeRef(repo, raw, fetched);
  } catch (cause) {
    if (cause instanceof Defer) return undefined;
    throw cause;
  }
}

function retryCommand(argv: readonly string[], value: string): string {
  const tokens: string[] = [];
  let replace = false;
  for (const arg of argv) {
    const eq = arg.indexOf("=");
    const opt = eq >= 0 ? arg.slice(0, eq) : arg;
    const isRef = opt.startsWith("--") && opt.length > 2 && "--ref".startsWith(opt);
    tokens.push(replace ? value : eq >= 0 && isRef ? `${opt}=${value}` : shQuote(arg));
    replace = !replace && eq < 0 && isRef;
  }
  return `orch.py ${tokens.join(" ")}`;
}

// _same_repo compares the literal project and remote spellings, without alias expansion.
function retryMatches(r: ResolvedScopeRef, repo: string): boolean {
  if (r.identity.kind === "unknown") {
    const proof = r.identity.proof;
    return typeof proof === "object" && repo === proof.fetch;
  }
  const claim = r.claimName;
  if (claim === "") return true;
  const path = repo.slice(repo.indexOf("/") + 1);
  const fold = (value: string) => (repo.startsWith("github.com/") ? value.toLowerCase() : value);
  const matches = (value: string) => fold(value) === fold(claim);
  const slash = claim.indexOf("/");
  if (slash < 0)
    return [
      repo.replaceAll("/", "-"),
      path.replaceAll("/", "-"),
      path.slice(path.lastIndexOf("/") + 1),
      r.project,
    ].some(matches);
  const full = qualifiedRepo(claim);
  if (full !== null) return fold(full) === fold(repo);
  const host = claim.slice(0, slash).toLowerCase();
  const qualified = host.includes(".") || host.includes(":") || host === "localhost";
  return matches(path) || (qualified && repository(host + claim.slice(slash)) === repo);
}

/** `orch_identity_corrections.retry` advisory line for `--full` on an unresolved claim ref. */
export function inputAdvisory(r: ResolvedScopeRef, argv: readonly string[]): string {
  const num = POS_INT.test(r.itemId);
  const choices: string[] = [];
  if (num)
    for (const raw of r.fetched) {
      const repo = repository(raw);
      if (repo === null || !retryMatches(r, repo)) continue;
      const gh = repo.startsWith("github.com/");
      const kinds = r.kind ? [r.kind] : gh ? (["pr"] as const) : (["pr", "issue"] as const);
      const scheme = repo.slice(0, repo.indexOf("/")).endsWith(":443") ? "http" : "https";
      for (const k of kinds)
        choices.push(
          gh
            ? k === "issue"
              ? `https://${repo}/issues/${r.itemId}`
              : `${repo}#${r.itemId}`
            : `${scheme}://${repo}/-/${k === "issue" ? "issues" : "merge_requests"}/${r.itemId}`,
        );
    }
  const note =
    num || r.itemId === "" ? "set FULL_REF" : "unsupported nonnumeric item ID; set FULL_REF";
  const cmds = (choices.length > 0 ? choices : [undefined]).map((c) =>
    retryCommand(argv, c === undefined ? '"${FULL_REF:?}"' : shQuote(c)),
  );
  return `advisory: unresolved input; candidates: ${choices.join(", ") || `none (${note} to a verified item)`}; retry: ${cmds.join(" or ")}\n`;
}

export { cleanRef, repository, strip };

/** Exact equality between a decoded JSON `Map` and a `ScopeIdentity` object. */
export function sameIdentity(actual: unknown, expected: ScopeIdentity): boolean {
  if (!(actual instanceof Map)) return false;
  const entries = Object.entries(expected);
  return (
    actual.size === entries.length &&
    entries.every(([k, v]) =>
      typeof v === "object" ? sameIdentity(actual.get(k), v) : actual.get(k) === v,
    )
  );
}
