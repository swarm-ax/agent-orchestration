// Which rows under the pull request's number are another repository's own items. Anything that could
// make Python count one for this pull request (a name the checkout declared before, commits it
// holds, an advisory other than the round's) leaves the row to Python.
import { git } from "../commands/ledger/log-repo.ts";
import { runGit, spawnTextExec } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./result.ts";

// The labels that name no repository by themselves, as `_claim` reads them: `N`, `pr N`, `#N`,
// `name#N`, and the suffixed forms it claims nothing from.
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const NAMED = pythonRegex(String.raw`^([a-z0-9_.-]+)#([0-9]+)\Z`, "i");
const SUFFIXED = pythonRegex(String.raw`^(?:pr-|#)?[0-9]+-[a-z0-9-]+\Z`, "i");
const SHA = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
// The fields by which Python ties a row to a checkout that holds its commits.
const RANGE = ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"];
const DECLARED = pythonRegex(String.raw`repo-name(.*)`, "i");
const NAME = pythonRegex(String.raw`[^a-z0-9_.-]+`, "i");

type Where = Parameters<typeof git>[0];

/** Whether the row names an object this checkout holds, or anything that is not a full object ID. */
function tied(row: Record<string, unknown>, where: Where): boolean {
  const env = { ...where.env, GIT_NO_LAZY_FETCH: "1" };
  return RANGE.some((field) => {
    const value = row[field];
    if (value === undefined || value === null) return false;
    if (typeof value !== "string" || !SHA.test(value)) return true;
    const argv = ["--no-replace-objects", "cat-file", "-e", value];
    return runGit(spawnTextExec, argv, { cwd: where.cwd, env }).code === 0;
  });
}

/** Every name a `Repo-name` line of this checkout's policy has ever held, on any ref. */
function declared(where: Where): string[] {
  const files = [".agents/orchestration.md", "AGENTS.md"];
  const log = ["--no-replace-objects", "log", "--all", "-m", "-p", "-i", "-G", "Repo-name"];
  const plain = ["--format=", "--no-textconv", "--no-ext-diff", "--no-color"];
  const found = git(where, [...log, ...plain, "--", ...files]);
  if (found.code !== 0) deferNow("the policy history is not readable");
  return found.stdout.split("\n").flatMap((line) => {
    const value = DECLARED.exec(line)?.[1];
    return value === undefined ? [] : value.split(NAME).filter((name) => name !== "");
  });
}

interface Checkout {
  repo: string;
  number: string;
  alias: (name: string) => string;
  where: Where;
}

/** For a row of another repository: whether Python's advisory is about it. `undefined` when the row
 * could stand for this pull request. */
export function otherItems({ repo, number, alias, where }: Checkout) {
  const fold = (name: string): string => alias(name).toLowerCase();
  let names: Set<string> | undefined;
  return (row: Record<string, unknown>): boolean | undefined => {
    const { ref: label, repo: other, ref_identity: held, event } = row;
    if (typeof other !== "string" || typeof label !== "string" || held !== undefined) return;
    if (other.trim() === "" || event === "review-cap") return;
    const own = fold(other);
    if (own === fold(repo)) return;
    const short = SHORT.exec(label);
    const named = short === null ? NAMED.exec(label) : null;
    if (short === null && named === null && !SUFFIXED.test(label)) return;
    if (named !== null && fold(named[1] ?? "") !== own) return;
    names ??= new Set(declared(where).map(fold));
    // `declared` has refused any `GIT_*` variable before this spawns git.
    if (names.has(own) || tied(row, where)) return;
    return (short?.[1] ?? named?.[2]) === number;
  };
}
