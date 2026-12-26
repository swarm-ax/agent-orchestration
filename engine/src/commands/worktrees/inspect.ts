import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { spawnTextExec } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import type { Env } from "../../slice-router/router.ts";

export type Context = { cwd: string; repo: string; env: Env; hours: number; github: boolean };
const markers = new Set(
  "rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD sequencer BISECT_LOG BISECT_START".split(
    " ",
  ),
);
export class EncodingError extends Error {}
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
export const hash = (path: string): string => createHash("sha256").update(path).digest("hex");

function run(ctx: Context, file: string, args: string[], timeoutMs: number, strict = true) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(ctx.env)) if (value !== undefined) env[key] = value;
  if (file === "git") env.GIT_OPTIONAL_LOCKS = "0";
  const result = spawnTextExec({
    file,
    args,
    cwd: file === "git" ? ctx.cwd : ctx.repo,
    env,
    timeoutMs,
    input: new Uint8Array(0),
  });
  if (result.kind !== "exit" || result.status !== 0) throw new Error("command failed");
  const output = utf8.decode(result.stdout);
  if (strict && output.includes("\ufffd")) throw new EncodingError();
  return output;
}
export function git(ctx: Context, path: string, ...args: string[]): string {
  // Status and remote branches only need nonemptiness.
  const strict = !["status", "branch"].includes(args[0] ?? "");
  return strip(run(ctx, "git", ["-C", path, ...args], 2000, strict));
}

export function resolveMissing(path: string, depth = 0): string {
  if (depth > 64) throw new Error("symlink resolution limit");
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const parent = dirname(path);
  if (parent === path) return path;
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info?.isSymbolicLink() === true)
    return resolveMissing(resolve(parent, readlinkSync(path)), depth + 1);
  return join(resolveMissing(parent, depth + 1), basename(path));
}
type Pull = {
  state: string;
  headRefName: string;
  headRefOid: string;
  headRepositoryOwner?: { login: string };
  headRepository?: { name: string };
};
function github(ctx: Context, branch: string, head: string) {
  try {
    const fields = "state,headRefOid,headRefName,headRepository,headRepositoryOwner";
    const args = ["pr", "list", "--state", "all", "--head", branch, "--limit", "100"];
    const prs = JSON.parse(run(ctx, "gh", args.concat("--json", fields), 15000)) as Pull[];
    const owner = JSON.parse(
      run(ctx, "gh", ["repo", "view", "--json", "nameWithOwner"], 15000),
    ) as { nameWithOwner: string };
    if (!Array.isArray(prs) || prs.length >= 100) return "unknown-pr";
    const matches = prs.filter(
      (p) =>
        p.headRefName === branch &&
        (
          (p.headRepositoryOwner?.login ?? "") +
          "/" +
          (p.headRepository?.name ?? "")
        ).toLowerCase() === owner.nameWithOwner.toLowerCase(),
    );
    if (matches.some((p) => p.state === "OPEN")) return "open-pr";
    const [pr] = matches;
    if (matches.length === 1 && pr && (pr.state === "MERGED" || pr.state === "CLOSED"))
      return pr.headRefOid === head ? null : "unpushed";
  } catch {
    // Unavailable evidence is never permission to remove.
  }
  return "unknown-pr";
}

function nested(atRoot: boolean, dirs: Set<string>, files: Set<string>) {
  const bare =
    files.has("HEAD") && dirs.has("objects") && (dirs.has("refs") || files.has("config"));
  return atRoot ? !files.has(".git") : dirs.has(".git") || files.has(".git") || bare;
}
function treeReason(path: string, dir: string, hours: number) {
  const cutoff = Date.now() - hours * 3600000;
  if (
    [join(path, ".git"), join(dir, "HEAD"), join(dir, "index")]
      .map((p) => statSync(p).mtimeMs)
      .some((mtime) => mtime > cutoff)
  )
    return "recent";
  const deadline = performance.now() + 1000;
  const stack = [path];
  let recent = false;
  try {
    while (stack.length) {
      const root = stack.pop() ?? path;
      const entries = readdirSync(root, { withFileTypes: true });
      if (performance.now() > deadline) return "nested";
      const dirs = new Set<string>(),
        files = new Set<string>();
      for (const entry of entries) {
        if (entry.name.includes("\ufffd")) throw new EncodingError();
        const name = join(root, entry.name);
        const directory =
          entry.isDirectory() ||
          (entry.isSymbolicLink() &&
            statSync(name, { throwIfNoEntry: false })?.isDirectory() === true);
        (directory ? dirs : files).add(entry.name);
        if (entry.isDirectory()) stack.push(name);
        if (root === path && entry.name === ".git") continue;
        if (!recent && lstatSync(name).mtimeMs > cutoff) recent = true;
      }
      if (nested(root === path, dirs, files)) return "nested";
    }
  } catch (error) {
    if (error instanceof EncodingError) throw error;
    return "nested";
  }
  return recent ? "recent" : null;
}
type Row = { path: string; branch: string | undefined; protected: boolean };
export function list(ctx: Context): Row[] {
  const raw = git(ctx, ctx.repo, "worktree", "list", "--porcelain", "-z");
  if (raw.includes("\r")) throw new EncodingError();
  const rows: Row[] = [];
  for (const record of raw.split("\0\0")) {
    const fields = record.split("\0"),
      first = fields[0];
    if (first === undefined || !first.startsWith("worktree ")) continue;
    rows.push({
      path: first.slice(9),
      branch: fields.find((f) => f.startsWith("branch refs/heads/"))?.slice(18),
      protected:
        !rows.length ||
        fields.some((f) => f === "locked" || f.startsWith("locked ") || f.startsWith("prunable")),
    });
  }
  return rows;
}
function ancestors(start: string, parents: Set<string>) {
  let path = start;
  while (dirname(path) !== path) {
    path = dirname(path);
    parents.add(path);
  }
}
function reason(ctx: Context, row: Row, parents: Set<string>, protectedPaths: Set<string>) {
  const { path, branch } = row;
  if (row.protected) return "protected";
  try {
    const real = realpathSync(path);
    if (protectedPaths.has(real)) return "protected";
    if (parents.has(path) || parents.has(real)) return "nested";
    const info = lstatSync(join(path, ".git"));
    if (!info.isFile() || !(info.mode & 0o444)) return "unreadable";
    const read = (...args: string[]) => git(ctx, path, ...args);
    const dir = read("rev-parse", "--absolute-git-dir");
    if (readdirSync(dir).some((e) => markers.has(e))) return "in-progress";
    const index = read("ls-files", "-v", "--stage", "-z").split("\0");
    if (index.some((e) => e.startsWith("160000 ", 2))) return "submodule";
    if (
      index.some((e) => e.startsWith("S") || (e.charAt(0) >= "a" && e.charAt(0) <= "z")) ||
      read("status", "--porcelain", "--untracked-files=normal")
    )
      return "dirty";
    const tree = treeReason(path, dir, ctx.hours);
    if (tree) return tree;
    if (
      read(
        "rev-list",
        "--max-count=1",
        "--single-worktree",
        "--glob=refs/worktree/*",
        "--not",
        "--remotes",
      )
    )
      return "unpushed";
    const head = read("rev-parse", "HEAD"),
      reachable = read("branch", "-r", "--contains", head);
    if (branch === undefined) return reachable ? null : "unpushed";
    if (ctx.github) return github(ctx, branch, head);
    return reachable ? "unknown-pr" : "unpushed";
  } catch (error) {
    if (error instanceof EncodingError) throw error;
    return "unreadable";
  }
}
export function inspect(
  ctx: Context,
  rows: Row[],
  branch?: string,
): Array<Row & { name: string; reason: string | null }> {
  const cwd = realpathSync(ctx.cwd),
    protectedPaths = new Set([cwd]),
    parents = new Set<string>(),
    names = new Map<string, number>();
  ancestors(cwd, protectedPaths);
  for (const row of rows) {
    const name = basename(row.path);
    names.set(name, (names.get(name) ?? 0) + 1);
    ancestors(row.path, parents);
    try {
      ancestors(resolveMissing(row.path), parents);
    } catch {
      // Prunable registrations still protect their lexical parents.
    }
  }
  return rows
    .filter((r) => branch === undefined || branch === r.branch)
    .map((r) => {
      const base = basename(r.path);
      let name = encodeURIComponent(base);
      for (const c of "!'()*")
        name = name.replaceAll(c, "%" + c.charCodeAt(0).toString(16).toUpperCase());
      if ((names.get(base) ?? 0) > 1) name += "~" + hash(r.path).slice(0, 12);
      return { ...r, name, reason: reason(ctx, r, parents, protectedPaths) };
    });
}
