import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// The repository guard for `orch mcp --install`: a target inside a git worktree or tracked by
// git is refused, both at the path given and at the path its symlinks resolve to. A `.git`
// entry in an ancestor is found without spawning; `gitProbe` also asks git, which sees
// GIT_DIR and GIT_WORK_TREE. A repository git cannot find from the target's directory (a bare
// dotfiles repository used only through an alias) is not detected.

type Env = NodeJS.ProcessEnv;
export type GitProbe = (dir: string, file: string, env: Env) => "tracked" | "worktree" | "none";

function nearestExisting(dir: string): string {
  let current = dir;
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  return current;
}

// The path a write would land on: symlinks followed; undefined for a broken symlink.
export function realTarget(path: string): string | undefined {
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  }
  const base = nearestExisting(dirname(path));
  const rest = path.slice(base.length);
  return join(realpathSync(base), rest);
}

// The closest ancestor holding a `.git` entry; an unreadable ancestor counts as one.
function gitAncestor(path: string): string | undefined {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    try {
      if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) !== undefined) return dir;
    } catch {
      return dir;
    }
    if (dirname(dir) === dir) return undefined;
  }
}

// `git -C dir` resolves relative GIT_DIR / GIT_WORK_TREE from `dir`, not from where the user
// set them, so they are made absolute first.
function absoluteGitEnv(env: Env): Env {
  const out = { ...env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    const value = out[key];
    if (value !== undefined && value !== "") out[key] = resolve(value);
  }
  return out;
}

export const gitProbe: GitProbe = (dir, file, rawEnv) => {
  const env = absoluteGitEnv(rawEnv);
  const run = (args: string[]) =>
    spawnSync("git", ["-C", dir, ...args], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
  if (run(["ls-files", "--error-unmatch", "--", file]).status === 0) return "tracked";
  return run(["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true" ? "worktree" : "none";
};

export function gitRefusal(path: string, env: Env, probe: GitProbe): string | undefined {
  const real = realTarget(path);
  if (real === undefined) return `${path} is a broken symlink`;
  for (const candidate of new Set([path, real])) {
    const repo = gitAncestor(candidate);
    if (repo !== undefined) return `${candidate} is inside the git worktree ${repo}`;
    const verdict = probe(nearestExisting(dirname(candidate)), candidate, env);
    if (verdict === "tracked") return `${candidate} is tracked by git`;
    if (verdict === "worktree") return `${candidate} is inside a git worktree`;
  }
  return undefined;
}
