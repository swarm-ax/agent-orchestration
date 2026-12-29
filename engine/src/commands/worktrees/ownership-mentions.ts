import { existsSync } from "node:fs";
import { join } from "node:path";

import { runGit } from "../../core/git-exec.ts";
import { spawnTextExec } from "../../core/git-text.ts";
import { pythonRegex } from "../../parity/regex.ts";

const separators = pythonRegex("[\\s|`\"'()\\[\\]<>{},;:=*#]+");
const punctuation = pythonRegex(String.raw`^\.\/|[.!?/]+$`, "g");
const commit = pythonRegex("^[0-9a-f]{7,64}$", "i");
const refPrefix = pythonRegex("^refs/(?:heads|tags|remotes)/");

/** The roots of this repository's checkouts, its ref names and their tips. */
function checkout(dir: string) {
  const git = (...args: string[]): string[] => {
    const options = { cwd: dir, env: process.env, keepEnv: [], timeoutMs: 5000 };
    const result = runGit(spawnTextExec, args, options);
    if (result.code !== 0) throw new Error("git unavailable");
    return result.stdout.split("\n").filter(Boolean);
  };
  const roots = git("worktree", "list", "--porcelain").flatMap((line) =>
    line.startsWith("worktree ") ? [line.slice("worktree ".length)] : [],
  );
  const names = new Set<string>();
  const tips: string[] = [];
  for (const line of git("for-each-ref", "--format=%(objectname) %(refname)")) {
    const [tip = "", ref = ""] = line.split(" ");
    const short = ref.replace(refPrefix, "");
    tips.push(tip);
    names.add(ref).add(short);
    if (ref.startsWith("refs/remotes/")) names.add(short.slice(short.indexOf("/") + 1));
  }
  names.delete("HEAD");
  return { top: git("rev-parse", "--show-toplevel")[0] ?? dir, roots, names, tips };
}

/**
 * Whether a text names a path, ref or commit tip of this checkout, or the repository itself. It
 * errs towards yes: a plan is only left to another repository when nothing here matches.
 */
export function checkoutMentions(dir: string, repo: string): (content: string) => boolean {
  const slug = repo.startsWith("/") ? undefined : repo.slice(repo.indexOf("/") + 1);
  let found: ReturnType<typeof checkout> | undefined;
  return (content) => {
    try {
      found ??= checkout(dir);
    } catch {
      return true;
    }
    const { top, roots, names, tips } = found;
    if (roots.some((root) => content.includes(root))) return true;
    return content.split(separators).some((raw) => {
      const token = raw.replace(punctuation, "");
      if (names.has(token) || (slug !== undefined && token.toLowerCase() === slug)) return true;
      if (commit.test(token)) return tips.some((tip) => tip.startsWith(token.toLowerCase()));
      // A relative file or directory that exists here; URLs and absolute paths are not one.
      const path = token.includes("/") || token.includes(".");
      return (
        path &&
        !token.startsWith("/") &&
        !token.split("/").includes("..") &&
        existsSync(join(top, token))
      );
    });
  };
}
