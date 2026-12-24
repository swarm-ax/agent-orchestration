import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
// The pull request a ref names, proved by the checkout: what `_resolve_input` (orch_gate_identity_refs.py)
// gives for a `github.com/owner/repo#N` ref that a fetch remote names.
import { git, repoOf } from "../commands/ledger/log-repo.ts";
import type { YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

// A lowercase github.com ref: the one spelling that needs no normalising to name its pull request.
export const PULL = pythonRegex(
  String.raw`^github\.com/([a-z0-9-]+/[a-z0-9_.-]+)#([1-9][0-9]{0,8})\Z`,
);

export type Subject = {
  ref: string;
  repo: string;
  number: string;
  /** The `ref_identity` a fetch remote proves for the ref. */
  identity: Record<string, unknown>;
  /** For another repository's own item under the number: whether Python's advisory is about it.
   * `undefined` when the row could stand for this pull request. */
  elsewhere: (row: Record<string, unknown>) => boolean | undefined;
};

// The labels that name no repository by themselves, as `_claim` reads them: `N`, `pr N`, `#N`,
// `name#N`, and the suffixed forms it claims nothing from.
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const NAMED = pythonRegex(String.raw`^([a-z0-9_.-]+)#([0-9]+)\Z`, "i");
const SUFFIXED = pythonRegex(String.raw`^(?:pr-|#)?[0-9]+-[a-z0-9-]+\Z`, "i");

export function subjectOf(ref: string, repo: string, assets: YamlMap, env: DispatchEnv): Subject {
  const [, path = "", number = ""] = PULL.exec(ref) ?? deferNow("ref form needs the claim rules");
  const where = { cwd: env.cwd, env: env.env ?? deferNow("no environment") };
  const aliases = repoAliases(assets);
  const alias = (name: string): string => aliasRepo(name, aliases) ?? name;
  if (repoOf("", where, alias) !== repo) deferNow("the receipt is for another repository");
  const spellings = ["https://github.com/", "git@github.com:", "ssh://git@github.com/"];
  const wanted = spellings.flatMap((prefix) => [prefix + path, `${prefix}${path}.git`]);
  const names = git(where, ["remote"])
    .stdout.split("\n")
    .filter((name) => name !== "");
  const fetched = names.map((name) => git(where, ["remote", "get-url", "--", name]).stdout.trim());
  if (!fetched.some((url) => wanted.includes(url))) deferNow("no remote proves the ref");
  const identity = {
    version: 1,
    authority: "github.com",
    repo_path: path,
    kind: "pr",
    item_id: number,
    proof: { fetch: `github.com/${path}` },
  };
  const elsewhere = (row: Record<string, unknown>): boolean | undefined => {
    const { ref: label, repo: other, ref_identity: held } = row;
    if (typeof other !== "string" || typeof label !== "string" || held !== undefined) return;
    const own = alias(other).toLowerCase();
    if (own === alias(repo).toLowerCase()) return;
    const short = SHORT.exec(label);
    const named = short === null ? NAMED.exec(label) : null;
    if (short === null && named === null) return SUFFIXED.test(label) ? false : undefined;
    if (named !== null && alias(named[1] ?? "").toLowerCase() !== own) return;
    return (short?.[1] ?? named?.[2]) === number;
  };
  return { ref, repo, number, identity, elsewhere };
}
