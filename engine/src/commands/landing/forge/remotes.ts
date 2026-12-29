// The forge remotes of a checkout (`orch_forge._landing_remote_repo`, `fetch_repositories`,
// `_checkout_forge_remotes`) and the `git ls-remote` of `orch_gate_target._advertised`, as land-check's
// fact reader reads them through `TargetPorts`. Git runs through the checkout's `Git` and the `Exec` port.
// A URL whose answer depends on Python's version or Unicode tables defers, with a fixed text: a remote
// URL can hold a credential.
import { gitEnv } from "../../../core/entry.ts";
import type { Exec, GitOptions } from "../../../core/entry.ts";
import { splitLines, strip } from "../../../core/yaml.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import type { Git } from "../../review/refs.ts";
import { Defer } from "../../review/report-text.ts";
import { forgeRepoIdentity } from "../forge-item.ts";
import type { TargetPorts } from "../ports.ts";

const DEFAULT_PORTS: Readonly<Record<string, number>> = {
  http: 80,
  https: 443,
  git: 9418,
  ssh: 22,
  "git+ssh": 22,
  "ssh+git": 22,
};
const SSH = ["ssh", "git+ssh", "ssh+git"];
const SCP = pythonRegex(String.raw`^(?:[^@/]+@)?([^:/]+):/?(.+)\Z`);
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
// What `int()` reads and Python 3.12's ASCII-digit check refuses: a sign, spaces and underscores.
const LENIENT = pythonRegex(String.raw`^ *[+-]?[0-9][0-9_]* *\Z`);
// C0 and DEL (`urlsplit` strips or drops some, by version) and non-ASCII (the NFKC netloc check and
// Unicode lower case).
const UNSURE = pythonRegex(String.raw`[^\x20-\x7e]`);
// The smallest `sys.set_int_max_str_digits` limit; a longer port depends on the setting.
const INT_DIGITS = 640;
const LS_REMOTE_MS = 5000;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const trimSlashes = (text: string, left: boolean): string => {
  let start = 0;
  let end = text.length;
  while (left && start < end && text[start] === "/") start++;
  while (end > start && text[end - 1] === "/") end--;
  return text.slice(start, end);
};

/** `f"{host.lower()}/{path.rstrip('/').removesuffix('.git')}"`. */
function repository(host: string, path: string): string {
  const trimmed = trimSlashes(path, false);
  return `${host.toLowerCase()}/${trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed}`;
}

/** `SplitResult.port`: null when absent, undefined for Python's ValueError. */
function portOf(text: string): number | null | undefined {
  if (text === "") return null;
  if (!DIGITS.test(text)) {
    if (LENIENT.test(text)) throw new Defer("Python before 3.12 reads this remote port with int()");
    return undefined;
  }
  if (text.length > INT_DIGITS)
    throw new Defer("Python's integer digit limit decides this remote port");
  const port = Number(text);
  return port <= 65535 ? port : undefined;
}

/** `urlsplit` after the scheme: the netloc, the path, and whether the query or fragment is set. */
function urlParts(after: string): { netloc: string; path: string; extra: boolean } {
  let rest = after;
  let netloc = "";
  if (rest.startsWith("//")) {
    const ends = ["/", "?", "#"].map((char) => after.indexOf(char, 2)).filter((at) => at >= 0);
    const end = Math.min(after.length, ...ends);
    [netloc, rest] = [after.slice(2, end), after.slice(end)];
  }
  const hash = rest.indexOf("#");
  const fragment = hash < 0 ? "" : rest.slice(hash + 1);
  const unhashed = hash < 0 ? rest : rest.slice(0, hash);
  const ask = unhashed.indexOf("?");
  const query = ask < 0 ? "" : unhashed.slice(ask + 1);
  const path = ask < 0 ? unhashed : unhashed.slice(0, ask);
  // An empty query or fragment is falsy in Python, so `?`, `#` and `?#` alone pass.
  return { netloc, path, extra: query !== "" || fragment !== "" };
}

/**
 * `hostname`, then GitHub's SSH host on 443 or a port other than the scheme's; undefined for
 * `port`'s ValueError.
 */
function hostOf(netloc: string, scheme: string, fallback: number): string | undefined {
  if (netloc.includes("[") || netloc.includes("]"))
    throw new Defer("Python's version decides a bracketed remote host");
  const info = netloc.slice(netloc.lastIndexOf("@") + 1);
  const split = info.indexOf(":");
  const hostname = split < 0 ? info : info.slice(0, split);
  // Even where urlsplit preserves the zone, _landing_remote_repo lowers the entire host.
  const port = portOf(split < 0 ? "" : info.slice(split + 1));
  if (port === undefined) return undefined;
  const host = hostname.toLowerCase();
  if (host === "ssh.github.com" && SSH.includes(scheme) && port === 443) return "github.com";
  return port !== null && port !== 0 && port !== fallback ? `${host}:${port}` : host;
}

/** The URL form: `urlsplit`'s scheme, query and fragment, the host and the path. */
function fromUrl(url: string): string | null {
  const colon = url.indexOf(":");
  // Every scheme with a port is one `urlsplit` accepts, and any other answers null either way.
  const scheme = url.slice(0, colon).toLowerCase();
  const fallback = DEFAULT_PORTS[scheme];
  if (!Object.hasOwn(DEFAULT_PORTS, scheme) || fallback === undefined) return null;
  const { netloc, path, extra } = urlParts(url.slice(colon + 1));
  if (extra) return null;
  const host = hostOf(netloc, scheme, fallback);
  return host === undefined ? null : repository(host, trimSlashes(path, true));
}

/** `_landing_remote_repo`: the `HOST[:PORT]/PATH` a fetch URL names, or null. */
export function landingRemoteRepo(url: string): string | null {
  if (UNSURE.test(url))
    throw new Defer("Python's version or Unicode tables decide this remote URL");
  if (url.includes("://")) return fromUrl(url);
  const match = SCP.exec(url);
  return match === null ? null : repository(match[1] ?? "", match[2] ?? "");
}

/** `fetch_repositories(core, root, "\n".join(names))`: each remote with the repository its URL names. */
export function fetchRepositories(
  git: Git,
  names: readonly string[],
): (readonly [string, string])[] {
  const found: (readonly [string, string])[] = [];
  // Python splits the joined names with `str.splitlines`, so a name holding `\v` is two names.
  for (const name of splitLines(names.join("\n"))) {
    const read = git(["remote", "get-url", "--", name]);
    if (read.code !== 0) continue;
    const actual = landingRemoteRepo(strip(read.text));
    if (actual !== null) found.push([name, forgeRepoIdentity(actual)]);
  }
  return found;
}

/** `_checkout_forge_remotes(core, root, repo, "\n".join(names))`: the remotes whose URL names `repo`. */
export function checkoutForgeRemotes(git: Git, repo: string, names: readonly string[]): string[] {
  const wanted = forgeRepoIdentity(repo);
  return fetchRepositories(git, names)
    .filter(([, actual]) => actual === wanted)
    .map(([name]) => name);
}

const passable = (text: string): boolean => !text.includes("\0") && text.isWellFormed();

/**
 * `_advertised`'s run: `git ls-remote --symref -- REMOTE HEAD` from `root` under 5 s, its stdout with
 * universal newlines, or null when it fails, times out or either pipe is not UTF-8. Decode the raw bytes before
 * replacement could make malformed stderr indistinguishable from a literal U+FFFD.
 */
export function advertisedHead(
  exec: Exec,
  root: string,
  env: GitOptions["env"],
  remote: string,
): string | null {
  if (!passable(root) || !passable(remote))
    throw new Defer("an ls-remote argument holds NUL or a lone surrogate");
  const args = ["ls-remote", "--symref", "--", remote, "HEAD"];
  const environment = gitEnv(env);
  if (
    Object.entries(environment).some(([key, value]) => key.includes("\0") || value.includes("\0"))
  )
    return null;
  const run = exec({
    file: "git",
    args,
    cwd: root,
    env: environment,
    timeoutMs: LS_REMOTE_MS,
    input: new Uint8Array(),
  });
  if (run.kind !== "exit" || run.status !== 0) return null;
  let out: string;
  try {
    out = utf8.decode(run.stdout);
    utf8.decode(run.stderr);
  } catch {
    return null;
  }
  return out.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/** The remote reads of `TargetPorts` over one checkout. */
export type RemotePorts = Pick<TargetPorts, "lsRemote" | "forgeRemotes">;

export function remotePorts(input: {
  readonly exec: Exec;
  /** The fact reader's Git for `root`, as `_git(root, ...)` runs it. */
  readonly git: Git;
  readonly root: string;
  readonly env: GitOptions["env"];
}): RemotePorts {
  const { exec, git, root, env } = input;
  return {
    lsRemote: (remote) => advertisedHead(exec, root, env, remote),
    forgeRemotes: (repo, names) => checkoutForgeRemotes(git, repo, names),
  };
}

// A conservative subset of parse_repo_endpoint. Uncertain fetch identities stay with Python.
const SIMPLE_ENDPOINT = pythonRegex(
  String.raw`^(?:[a-z0-9][a-z0-9-]*\.)+[a-z0-9]+/[A-Za-z0-9_~][A-Za-z0-9_~-]*/[A-Za-z_~-][A-Za-z0-9_~-]*\Z`,
);
export function hasSimpleFetchEndpoint(git: Git): boolean {
  return fetchRepositories(git, git(["remote"]).text.split("\n")).some(([, repo]) =>
    SIMPLE_ENDPOINT.test(repo),
  );
}
