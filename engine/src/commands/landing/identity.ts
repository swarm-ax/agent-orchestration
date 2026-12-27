// Repository names in the ledger: `_repo_key`, `_alias_repo`, `_repo_aliases` and the Repo-name grammar.
import { preference } from "../../core/assets.ts";
import { strip } from "../../core/yaml.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { Defer, isAscii } from "../review/report-text.ts";

export type Aliases = ReadonlyMap<string, string>;

const REPO_NAME = pythonRegex(String.raw`^[A-Za-z0-9_.-]+\Z`);

/** `os.path.normpath` on POSIX; `_repo_key` keeps only its last segment, so `//` needs no case. */
function normpath(path: string): string {
  const rooted = path.startsWith("/");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== ".." || (!rooted && (parts.length === 0 || parts.at(-1) === "..")))
      parts.push(part);
    else parts.pop();
  }
  const joined = (rooted ? "/" : "") + parts.join("/");
  return joined === "" ? "." : joined;
}

/** `_repo_key`: the last segment after either separator, or `unknown`. */
export function repoKey(raw: string): string {
  let text = strip(raw);
  while (text.endsWith("/") || text.endsWith("\\")) text = text.slice(0, -1);
  const path = normpath(text);
  const last = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  return last === "" ? "unknown" : last;
}

/** `_alias_repo`. */
export const aliasRepo = (raw: unknown, aliases: Aliases): string | null =>
  typeof raw === "string" ? (aliases.get(repoKey(raw)) ?? raw) : null;

/** `alias_closure`: chains resolved, each cycle mapped to its smallest member. */
function aliasClosure(aliases: Aliases): Map<string, string> {
  const result = new Map<string, string>();
  for (const name of aliases.keys()) {
    const path: string[] = [];
    let current = name;
    while (aliases.has(current) && !path.includes(current) && !result.has(current)) {
      path.push(current);
      current = aliases.get(current) ?? current;
    }
    if (path.includes(current)) {
      const cycle = path.slice(path.indexOf(current));
      current = cycle.reduce((least, part) => (part < least ? part : least));
    } else current = result.get(current) ?? current;
    for (const part of path) result.set(part, current);
  }
  return result;
}

/** `_repo_aliases`: the valid `preferences.ledger.repo_aliases` pairs, keyed and closed. */
export function repoAliases(assets: YamlMap): Aliases {
  const mapping = preference(assets, "ledger.repo_aliases");
  const pairs = new Map<string, string>();
  if (mapping instanceof Map)
    for (const old of mapping.keys()) {
      const target = mapping.get(old);
      if (strip(old) === "" || typeof target !== "string") continue;
      const key = repoKey(target);
      if (key !== "." && key !== ".." && key !== "unknown") pairs.set(repoKey(old), key);
    }
  // A cycle's smallest member compares code points in Python and UTF-16 units here.
  if ([...pairs.keys()].some((key) => Array.from(key).length !== key.length))
    throw new Defer("astral alias name");
  return aliasClosure(pairs);
}

/** `_typed_process_field("Repo-name", raw)`; Python's `\w` decides non-ASCII names. */
export function validRepoName(raw: string): boolean {
  if (!isAscii(raw)) throw new Defer("non-ASCII Repo-name");
  return REPO_NAME.test(raw) && raw !== "." && raw !== "..";
}
