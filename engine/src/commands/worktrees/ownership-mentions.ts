import { existsSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";

import { runGit } from "../../core/git-exec.ts";
import { spawnTextExec } from "../../core/git-text.ts";
import { pythonRegex } from "../../parity/regex.ts";

const separators = pythonRegex("[\\s|`\"'()\\[\\]<>{},;:=*#]+");
const punctuation = pythonRegex(String.raw`^\.\/|[.!?/]+$`, "g");
const trailing = pythonRegex(String.raw`[.,;:!?)\]}]+$`);
const commit = pythonRegex("^[0-9a-f]{7,64}$", "i");
const refPrefix = pythonRegex("^refs/(?:heads|tags|remotes)/");

/** The roots of this repository's checkouts, its ref names, their tips and every worktree HEAD. */
function checkout(dir: string) {
  const git = (...args: string[]): string[] => {
    const options = { cwd: dir, env: process.env, keepEnv: [], timeoutMs: 5000 };
    const result = runGit(spawnTextExec, args, options);
    if (result.code !== 0) throw new Error("git unavailable");
    return result.stdout.split("\n").filter(Boolean);
  };
  const worktrees = git("worktree", "list", "--porcelain");
  const field = (key: string) =>
    worktrees.flatMap((line) => (line.startsWith(`${key} `) ? [line.slice(key.length + 1)] : []));
  const roots = field("worktree");
  const names = new Set<string>();
  // A detached HEAD has no ref to list it.
  const tips = field("HEAD");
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

/** Whether an absolute path resolves, through any link, to a checkout root or inside one. */
function within(path: string, roots: string[]): boolean {
  let resolved: string;
  try {
    resolved = realpathSync(path);
  } catch {
    return false;
  }
  return roots.some((root) => resolved === root || resolved.startsWith(root + sep));
}

const quoting = pythonRegex("[|`\"'<>]+");
// The start of an absolute path: a slash that opens a word and is not a URL's `//`.
const pathStart = pythonRegex(String.raw`(?<![^\s(\[{=:])/(?!/)`, "g");

/**
 * Whether an absolute path with spaces leads here: from each path start, every cut at a word end,
 * up to the end of its cell, quote or line.
 */
function namesWithin(content: string, roots: string[]): boolean {
  return content
    .split("\n")
    .flatMap((line) => line.split(quoting))
    .some((segment) =>
      [...segment.matchAll(pathStart)].some((start) => {
        const words = segment.slice(start.index).split(" ");
        return words.some((_, i) => {
          const path = words.slice(0, i + 1).join(" ");
          return within(path.trimEnd().replace(trailing, ""), roots);
        });
      }),
    );
}

/** A relative file or directory that exists here; a bare word counts only as a directory. */
function exists(top: string, token: string): boolean {
  if (token === "" || token.split("/").includes("..")) return false;
  const path = join(top, token);
  if (token.includes("/") || token.includes(".")) return existsSync(path);
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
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
    if (roots.some((root) => content.includes(root)) || namesWithin(content, roots)) return true;
    return content.split(separators).some((raw) => {
      const token = raw.replace(punctuation, "");
      if (names.has(token) || (slug !== undefined && token.toLowerCase() === slug)) return true;
      if (commit.test(token)) return tips.some((tip) => tip.startsWith(token.toLowerCase()));
      // A URL is split at its scheme's colon, leaving `//host/...`, which names nothing here.
      if (token.startsWith("/")) return !raw.startsWith("//") && within(token, roots);
      return exists(top, token);
    });
  };
}
