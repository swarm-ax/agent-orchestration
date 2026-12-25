import { deferNow } from "../commands-dispatch/result.ts";
// Which rows under the pull request's number are another repository's own items. Anything that could
// make Python count one for this pull request (a name the checkout declared before, commits it
// holds, an advisory other than the round's) leaves the row to Python.
import type { git } from "../commands/ledger/log-repo.ts";
import { runGit, spawnTextExec } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { classifyOtherItem } from "./other-identity.ts";

// The labels that name no repository by themselves, as `_claim` reads them: `N`, `pr N`, `#N`,
// `name#N`, and the suffixed forms it claims nothing from.
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const NAMED = pythonRegex(String.raw`^([a-z0-9_.-]+)#([0-9]+)\Z`, "i");
const SUFFIXED = pythonRegex(String.raw`^(?:pr-|#)?[0-9]+-[a-z0-9-]+\Z`, "i");
const SHA = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
// The fields by which Python ties a row to a checkout that holds its commits.
const RANGE = ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"];
// A repository name Python prints: anything else, it reads as naming no project.
const PLAIN = pythonRegex(String.raw`^[\w.-]+\Z`);
const DECLARED = pythonRegex(String.raw`repo-name(.*)`, "i");
// What `Repo-name` does not allow: Python's `\w` covers every alphabet.
const NAME = pythonRegex(String.raw`[^\w.-]+`);
const DELETED = pythonRegex(String.raw`^0+\Z`);
// Both policy files, from the top of the checkout wherever the call runs.
const FILES = [":(top).agents/orchestration.md", ":(top)AGENTS.md"];
// Every version, whatever the user's `log.showRoot`, `log.diffMerges` and `diff.relative` say.
const VERSIONS = ["log", "--all", "--root", "--diff-merges=separate", "--no-relative"];
const BLOBS = ["--no-renames", "--raw", "--no-abbrev", "--format=", "--", ...FILES];

type Where = Parameters<typeof git>[0];
export type GitQuery = { where: Where; argv: readonly string[]; code: number; stdout: string };

/** Replays recorded git queries; returns false on any exit code or stdout change. */
export function replayGitQueries(queries: readonly GitQuery[]): boolean {
  const seen = new Set<string>();
  for (const q of queries) {
    const key = `${q.where.cwd}\0${q.argv.join("\0")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const now = runGit(spawnTextExec, q.argv, q.where);
    if (now.code !== q.code || now.stdout !== q.stdout) return false;
  }
  return true;
}

/** Git on the objects already here: a partial clone is never fetched into. */
function local(where: Where, argv: readonly string[], queries?: GitQuery[]) {
  const env = { ...where.env, GIT_NO_LAZY_FETCH: "1" };
  const full = ["--no-replace-objects", ...argv];
  const res = runGit(spawnTextExec, full, { cwd: where.cwd, env });
  queries?.push({ where: { cwd: where.cwd, env }, argv: full, code: res.code, stdout: res.stdout });
  return res;
}

/** Whether the row names an object this checkout holds, or anything that is not a full object ID. */
function tied(row: Record<string, unknown>, where: Where, queries?: GitQuery[]): boolean {
  return RANGE.some((field) => {
    const value = row[field];
    if (value === undefined || value === null) return false;
    if (typeof value !== "string" || !SHA.test(value)) return true;
    return local(where, ["cat-file", "-e", value], queries).code === 0;
  });
}

/** Every version of either policy file on any ref, and whether one was ever a symbolic link. */
export function policyVersions(
  where: Where,
  queries?: GitQuery[],
): { blobs: string[]; linked: boolean } {
  const listed = local(where, [...VERSIONS, ...BLOBS], queries);
  if (listed.code !== 0) deferNow("the policy history is not readable");
  const blobs = new Set<string>();
  let linked = false;
  for (const line of listed.stdout.split("\n")) {
    if (!line.startsWith(":")) continue;
    const [, mode, , blob] = line.split(" ");
    linked ||= mode === "120000";
    if (blob !== undefined && !DELETED.test(blob)) blobs.add(blob);
  }
  return { blobs: [...blobs], linked };
}

/** The lines of these versions that hold one of the words, in any case. */
export function policyLines(
  where: Where,
  blobs: readonly string[],
  words: readonly string[],
  queries?: GitQuery[],
): string[] {
  if (blobs.length === 0) return [];
  const wanted = words.flatMap((word) => ["-e", word]);
  const found = local(where, ["grep", "--text", "-i", "-h", "-F", ...wanted, ...blobs], queries);
  // 1 is "no line matches"; anything else, such as a blob that is not here, defers.
  if (found.code !== 0 && found.code !== 1) deferNow("a policy version is not readable");
  return found.stdout.split("\n").filter((line) => line !== "");
}

/** Every name a `Repo-name` line has held in any version of the policy files, on any ref. */
function declared(where: Where, queries?: GitQuery[]): string[] {
  return policyLines(where, policyVersions(where, queries).blobs, ["repo-name"], queries).flatMap(
    (line) => {
      const value = DECLARED.exec(line)?.[1];
      return value === undefined ? [] : value.split(NAME).filter((name) => name !== "");
    },
  );
}

interface Checkout {
  repo: string;
  number: string;
  alias: (name: string) => string;
  where: Where;
  ref?: string;
  path?: string;
  remotes?: ReadonlySet<string> | undefined;
  queries?: GitQuery[] | undefined;
}

/** For a row of another repository: whether Python's advisory is about it. `undefined` when the row
 * could stand for this pull request. */
export function otherItems({ repo, number, alias, where, ref, path, remotes, queries }: Checkout) {
  const fold = (name: string): string => alias(name).toLowerCase();
  let names: Set<string> | undefined;
  const declaredNames = (): Set<string> => (names ??= new Set(declared(where, queries).map(fold)));
  const isForeign = (row: Record<string, unknown>): boolean => {
    const other = row.repo;
    if (typeof other !== "string" || !PLAIN.test(other)) return false;
    const own = fold(other);
    return own !== fold(repo) && !declaredNames().has(own) && !tied(row, where, queries);
  };
  const legacyShort = (row: Record<string, unknown>, label: string): boolean | undefined => {
    const other = row.repo;
    if (typeof other !== "string" || !PLAIN.test(other)) return undefined;
    const own = fold(other);
    if (own === fold(repo)) return undefined;
    const short = SHORT.exec(label);
    const named = short === null ? NAMED.exec(label) : null;
    if (short === null && named === null && !SUFFIXED.test(label)) return undefined;
    if (named !== null && fold(named[1] ?? "") !== own) return undefined;
    if (declaredNames().has(own) || tied(row, where, queries)) return undefined;
    return (short?.[1] ?? named?.[2]) === number;
  };
  return (row: Record<string, unknown>): boolean | undefined => {
    const { ref: label, ref_identity: held, event } = row;
    if (typeof label !== "string" || event === "review-cap") return;
    if (held === undefined) {
      const legacy = legacyShort(row, label);
      if (legacy !== undefined) return legacy;
    }
    if (path === undefined || ref === undefined) return;
    return classifyOtherItem(row, {
      repo,
      ref,
      path,
      number,
      remotes,
      fold,
      isForeign,
      isDeclared: (name) => declaredNames().has(name),
    });
  };
}
