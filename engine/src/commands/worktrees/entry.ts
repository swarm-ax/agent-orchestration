/**
 * `orch.py worktrees` (the plain read form): a port of `orch_worktrees.worktrees_cmd` on the
 * defaults. It defers on any argument (`--retire` changes git state), on `preferences.worktrees` or
 * a `Worktrees` policy, on `GIT_*` or git config that could run a program, on a stat it cannot
 * match and on any git failure; `orch.py` answers those.
 */
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import {
  exact,
  git,
  hex,
  loosely,
  MIN_IDLE_HOURS,
  requireDefaults,
  requireNoPrograms,
  saveSummary,
  type Context,
} from "./host.ts";

type Checkout = { path: string; branch: string | undefined; fields: string[] };

const MARKERS = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer",
  "BISECT_LOG",
  "BISECT_START",
];
// Python gives a tree walk one second and then says `nested`; a walk this slow is left to it.
const WALK_LIMIT_MS = 500;
const assumed = pythonRegex("^[a-zS]");
const unsafe = pythonRegex("[!'()*]", "g");

const parentsOf = (path: string): string[] => {
  const parent = dirname(path);
  return parent === path ? [] : [parent, ...parentsOf(parent)];
};

function checkouts(ctx: Context): Checkout[] {
  const found: Checkout[] = [];
  for (const record of git(ctx, ctx.cwd, "worktree", "list", "--porcelain", "-z").split("\0\0")) {
    const fields = record.split("\0");
    const first = fields[0] ?? "";
    if (!first.startsWith("worktree ")) continue;
    const path = first.slice(9);
    if (resolve(path) !== path) deferNow("a worktree path Python would normalize");
    const branch = fields.find((field) => field.startsWith("branch refs/heads/"))?.slice(18);
    found.push({ path, branch, fields });
  }
  return found;
}

/** Node reports a link loop or an unreadable target differently from Python: those defer. */
function linksDirectory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return deferNow("the stat of a link failed");
  }
}

/** The newest of the git files; one that cannot be statted (no index) defers. */
function touched(files: readonly string[]): number {
  try {
    return Math.max(...files.map((file) => statSync(file).mtimeMs));
  } catch {
    return deferNow("the stat of a git file failed");
  }
}

/** A directory's entries as `os.walk` splits them: a link to a directory counts as one. */
function split(dir: string): { dirs: string[]; files: string[]; real: string[] } {
  const dirs: string[] = [];
  const files: string[] = [];
  const real: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = exact(entry.name);
    if (entry.isDirectory()) real.push(name);
    const linked = entry.isSymbolicLink() && linksDirectory(join(dir, name));
    (entry.isDirectory() || linked ? dirs : files).push(name);
  }
  return { dirs, files, real };
}

function treeReason(path: string, gitdir: string): string | undefined {
  const cutoff = Date.now() - MIN_IDLE_HOURS * 3_600_000;
  const stamps = [join(path, ".git"), join(gitdir, "HEAD"), join(gitdir, "index")];
  if (touched(stamps) > cutoff) return "recent";
  const deadline = performance.now() + WALK_LIMIT_MS;
  const pending = [path];
  let recent = false;
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    if (performance.now() > deadline) deferNow("the tree walk is too slow to match Python");
    let listed: ReturnType<typeof split>;
    try {
      listed = split(dir);
      const { dirs, files } = listed;
      if (dir === path) {
        if (!files.includes(".git")) return "nested";
        files.splice(files.indexOf(".git"), 1);
      } else if (
        dirs.includes(".git") ||
        files.includes(".git") ||
        (files.includes("HEAD") &&
          dirs.includes("objects") &&
          (dirs.includes("refs") || files.includes("config")))
      )
        return "nested";
      recent ||= [...dirs, ...files].some((name) => lstatSync(join(dir, name)).mtimeMs > cutoff);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === undefined) throw error;
      return "nested";
    }
    for (const name of listed.real) pending.push(join(dir, name));
  }
  return recent ? "recent" : undefined;
}

/** `_keep_reason` with no PR adapter, after the `protected` records. */
function inspect(ctx: Context, checkout: Checkout, cwd: string, parents: Set<string>) {
  const { path, branch } = checkout;
  try {
    const resolved = realpathSync(path);
    if (resolved === cwd || parentsOf(cwd).includes(resolved)) return "protected";
    if (parents.has(resolved) || parents.has(path)) return "nested";
    const mode = lstatSync(join(path, ".git")).mode;
    if ((mode & 0o170000) !== 0o100000 || (mode & 0o444) === 0) return "unreadable";
    const gitdir = git(ctx, path, "rev-parse", "--absolute-git-dir");
    if (readdirSync(gitdir).some((name) => MARKERS.includes(name))) return "in-progress";
    requireNoPrograms(ctx, path);
    const entries = git(ctx, path, "ls-files", "-v", "--stage", "-z").split("\0");
    if (entries.some((entry) => entry.slice(2, 9) === "160000 ")) return "submodule";
    // `-v` marks assume-unchanged entries in lower case and skip-worktree ones with `S`.
    if (entries.some((entry) => assumed.test(entry))) return "dirty";
    if (git(ctx, path, "status", "--porcelain", "--untracked-files=normal") !== "") return "dirty";
    const tree = treeReason(path, gitdir);
    if (tree !== undefined) return tree;
    const local = ["--single-worktree", "--glob=refs/worktree/*", "--not", "--remotes"];
    if (git(ctx, path, "rev-list", "--max-count=1", ...local) !== "") return "unpushed";
    const head = git(ctx, path, "rev-parse", "HEAD");
    const reachable = git(ctx, path, "branch", "-r", "--contains", head) !== "";
    if (!reachable) return "unpushed";
    return branch === undefined ? undefined : "unknown-pr";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    return "unreadable";
  }
}

const isProtected = ({ fields }: Checkout): boolean =>
  fields.some(
    (field) => field === "locked" || field.startsWith("locked ") || field.startsWith("prunable"),
  );

/** `quote_from_bytes(name, safe="-._~")`. */
const quoted = (name: string): string =>
  encodeURIComponent(name).replaceAll(
    unsafe,
    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase(),
  );

export function runWorktrees(argv: readonly string[], ctx: Context): CommandResult {
  return guarded(() => {
    if (argv.length > 0) deferNow("flag not ported");
    requireDefaults(ctx);
    const records = checkouts(ctx);
    const parents = new Set<string>();
    const names = new Map<string, number>();
    for (const { path } of records) {
      for (const parent of [...parentsOf(path), ...parentsOf(loosely(path))]) parents.add(parent);
      names.set(basename(path), (names.get(basename(path)) ?? 0) + 1);
    }
    const cwd = realpathSync(ctx.cwd);
    const retirable: string[] = [];
    const lines = records.map((checkout, index) => {
      const { path, branch } = checkout;
      let id = quoted(basename(path));
      if ((names.get(basename(path)) ?? 0) > 1) id += "~" + hex(path).slice(0, 12);
      const reason =
        index === 0 || isProtected(checkout) ? "protected" : inspect(ctx, checkout, cwd, parents);
      if (reason !== undefined) return `keep ${id} ${reason}`;
      if (branch === undefined) retirable.push(path);
      return `retire ${id}`;
    });
    saveSummary(ctx, retirable)();
    return handled(0, [...lines, "action: ok"]);
  });
}
