import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";

import { spawnTextExec } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import type { Env } from "../../slice-router/router.ts";
import { markWrite } from "../../slice-router/wrote.ts";

export type Context = { cwd: string; repo: string; env: Env; hours: number; github: boolean };
const markers =
  "rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD sequencer BISECT_LOG BISECT_START";
export class EncodingError extends Error {}
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
export const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const hash = (path: string): string => createHash("sha256").update(path).digest("hex");
function exec(ctx: Context, file: string, args: string[], timeoutMs: number) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(ctx.env)) if (v !== undefined) env[k] = v;
  if (file === "git") env.GIT_OPTIONAL_LOCKS = "0";
  const cwd = file === "git" ? ctx.cwd : ctx.repo;
  return spawnTextExec({ file, args, cwd, env, timeoutMs, input: new Uint8Array(0) });
}
export function remove(ctx: Context, path: string): boolean {
  markWrite(path);
  // Zero disables the timeout. The native spawn rejects an explicit undefined timeout.
  const result = exec(ctx, "git", ["-C", ctx.repo, "worktree", "remove", path], 0);
  if (result.kind !== "exit") throw new Error("cannot start git");
  return result.status === 0;
}
function run(ctx: Context, file: string, args: string[], timeoutMs: number, strict = true) {
  const result = exec(ctx, file, args, timeoutMs);
  if (result.kind !== "exit" || result.status !== 0) throw new Error("command failed");
  if (!strict) return utf8.decode(result.stdout);
  try {
    return strictUtf8.decode(result.stdout);
  } catch {
    throw new EncodingError();
  }
}
export function git(ctx: Context, path: string, ...args: string[]): string {
  const strict = !["status", "branch"].includes(args[0] ?? "");
  const output = run(ctx, "git", ["-C", path, ...args], 2000, strict);
  if (args[0] === "rev-parse" && output.includes("\r")) throw new EncodingError();
  return strip(output);
}
export function topDir(ctx: Context): string | undefined {
  const res = exec(ctx, "git", ["-C", ctx.repo, "rev-parse", "--show-toplevel"], 2000);
  if (res.kind !== "exit") return undefined;
  const notRepo = res.status === 128 && utf8.decode(res.stderr).includes("not a git repository");
  if (res.status !== 0) return notRepo ? "" : undefined;
  try {
    const top = strictUtf8.decode(res.stdout).slice(0, -1);
    if (top !== strip(top)) return undefined;
    return top && !top.includes("\r") && fs.statSync(top).isDirectory() ? top : undefined;
  } catch {
    return undefined;
  }
}
function isLinkStep(next: string, strict: boolean, more: number) {
  try {
    const info = fs.lstatSync(next);
    if (info.isSymbolicLink()) return true;
    if (strict && more && !info.isDirectory()) throw new EncodingError();
  } catch (error) {
    if (error instanceof EncodingError) throw error;
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw new EncodingError();
  }
  return false;
}
function expandLink(parts: string[], seen: Map<string, string>, next: string, links: number) {
  const t = links > 64 ? "\0" : fs.readlinkSync(next);
  if (t.includes("\ufffd") || t.includes("\0") || t.startsWith("//")) throw new EncodingError();
  const more = t.split("/");
  seen.set(next, "");
  parts.push(next, "\0");
  for (let i = more.length; i--;) parts.push(more[i] ?? "");
  return t.startsWith("/");
}
export function resolveMissing(input: string, strict = false): string {
  const parts = input.split("/").reverse(),
    seen = new Map<string, string>();
  let count = parts.length,
    path = "/",
    links = 0;
  while (count) {
    const name = parts.pop() ?? "";
    if (name === "\0") {
      seen.set(parts.pop() ?? "", path);
      continue;
    }
    count--;
    if (!name || name === ".") continue;
    if (name === "..") {
      path = dirname(path);
      continue;
    }
    const next = path === "/" ? "/" + name : path + "/" + name;
    if (!isLinkStep(next, strict, count)) {
      path = next;
      continue;
    }
    const cached = seen.get(next);
    if (cached !== undefined) {
      if (!cached && strict) throw new EncodingError();
      path = cached || next;
      continue;
    }
    const before = parts.length;
    if (expandLink(parts, seen, next, ++links)) path = "/";
    count += parts.length - before - 2;
  }
  return path;
}
type Pull = Record<"state" | "headRefName" | "headRefOid", string> & {
  headRepositoryOwner?: { login: string };
  headRepository?: { name: string };
};
function github(ctx: Context, branch: string, head: string) {
  try {
    const tail =
      "--limit 100 --json state,headRefOid,headRefName,headRepository,headRepositoryOwner";
    const args = ["pr", "list", "--state", "all", "--head", branch, ...tail.split(" ")];
    const prs = JSON.parse(run(ctx, "gh", args, 15000)) as Pull[];
    const repo = run(ctx, "gh", "repo view --json nameWithOwner".split(" "), 15000);
    const want = (JSON.parse(repo) as { nameWithOwner: string }).nameWithOwner.toLowerCase();
    if (!Array.isArray(prs) || prs.length >= 100) return "unknown-pr";
    const matches = prs.filter((p) => {
      if (p.headRefName !== branch) return false;
      const owner = p.headRepositoryOwner?.login;
      const repoName = p.headRepository?.name;
      if (
        (owner !== undefined && typeof owner !== "string") ||
        (repoName !== undefined && typeof repoName !== "string")
      )
        throw new Error("invalid repository");
      return (
        owner !== undefined &&
        repoName !== undefined &&
        (owner + "/" + repoName).toLowerCase() === want
      );
    });
    if (matches.some((p) => p.state === "OPEN")) return "open-pr";
    const [pr] = matches;
    if (matches.length === 1 && pr && (pr.state === "MERGED" || pr.state === "CLOSED"))
      return pr.headRefOid === head ? null : "unpushed";
  } catch {
    return "unknown-pr";
  }
  return "unknown-pr";
}
function isSymlinkDir(name: string) {
  try {
    return fs.statSync(name).isDirectory();
  } catch {
    return false;
  }
}
function nested(atRoot: boolean, d: Set<string>, f: Set<string>) {
  const bare = f.has("HEAD") && d.has("objects") && (d.has("refs") || f.has("config"));
  return atRoot ? !f.has(".git") : d.has(".git") || f.has(".git") || bare;
}
function treeReason(path: string, dir: string, hours: number) {
  const cutoff = Date.now() - hours * 3600000;
  if (
    [join(path, ".git"), join(dir, "HEAD"), join(dir, "index")]
      .map((p) => fs.statSync(p).mtimeMs)
      .some((t) => t > cutoff)
  )
    return "recent";
  const deadline = performance.now() + 1000,
    stack = [path];
  let recent = false;
  try {
    while (stack.length) {
      const root = stack.pop() ?? path;
      const entries = fs.readdirSync(root, { withFileTypes: true });
      if (performance.now() > deadline) return "nested";
      const dirs = new Set<string>(),
        files = new Set<string>();
      for (const entry of entries) {
        if (entry.name.includes("\ufffd")) throw new EncodingError();
        const name = join(root, entry.name);
        (entry.isDirectory() || (entry.isSymbolicLink() && isSymlinkDir(name)) ? dirs : files).add(
          entry.name,
        );
        if (entry.isDirectory()) stack.push(name);
        if (root === path && entry.name === ".git") continue;
        if (!recent && fs.lstatSync(name).mtimeMs > cutoff) recent = true;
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
export type Entry = Row & {
  name: string;
  reason: string | null | { head: string; lookup: () => string | null };
};
export function list(ctx: Context): Row[] {
  const raw = git(ctx, ctx.repo, "worktree", "list", "--porcelain", "-z");
  if (raw.includes("\r")) throw new EncodingError();
  const rows: Row[] = [];
  for (const record of raw.split("\0\0")) {
    const fields = record.split("\0");
    if (fields[0]?.startsWith("worktree ") !== true) continue;
    rows.push({
      path: fields[0].slice(9),
      branch: fields.find((f) => f.startsWith("branch refs/heads/"))?.slice(18),
      protected:
        !rows.length ||
        fields.some((f) => f === "locked" || f.startsWith("locked ") || f.startsWith("prunable")),
    });
  }
  return rows;
}
function ancestors(start: string, parents: Set<string>) {
  for (let p = start; dirname(p) !== p; p = dirname(p)) parents.add(dirname(p));
}
function reason(ctx: Context, row: Row, parents: Set<string>, protectedPaths: Set<string>) {
  const { path, branch } = row;
  if (row.protected) return "protected";
  try {
    const real = fs.realpathSync(path);
    if (protectedPaths.has(real)) return "protected";
    if (parents.has(path) || parents.has(real)) return "nested";
    const info = fs.lstatSync(join(path, ".git"));
    if (!info.isFile() || !(info.mode & 0o444)) return "unreadable";
    const read = (...args: string[]) => git(ctx, path, ...args);
    const dir = read("rev-parse", "--absolute-git-dir");
    if (fs.readdirSync(dir).some((e) => markers.split(" ").includes(e))) return "in-progress";
    const index = read("ls-files", "-v", "--stage", "-z").split("\0");
    if (index.some((e) => e.startsWith("160000 ", 2))) return "submodule";
    const dirty = (e: string) => e.startsWith("S") || (e.charAt(0) >= "a" && e.charAt(0) <= "z");
    if (index.some(dirty) || read("status", "--porcelain", "--untracked-files=normal"))
      return "dirty";
    const tree = treeReason(path, dir, ctx.hours);
    if (tree) return tree;
    const rev = "rev-list --max-count=1 --single-worktree --glob=refs/worktree/* --not --remotes";
    if (read(...rev.split(" "))) return "unpushed";
    const head = read("rev-parse", "HEAD"),
      reachable = read("branch", "-r", "--contains", head);
    if (branch === undefined) return reachable ? null : "unpushed";
    return ctx.github
      ? { head, lookup: () => github(ctx, branch, head) }
      : reachable
        ? "unknown-pr"
        : "unpushed";
  } catch (error) {
    if (error instanceof EncodingError) throw error;
    return "unreadable";
  }
}
export function inspect(ctx: Context, rows: Row[], branch?: string, path?: string): Entry[] {
  const cwd = fs.realpathSync(ctx.cwd),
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
    } catch (error) {
      if (error instanceof EncodingError) throw error;
    }
  }
  return rows
    .filter(
      (r) =>
        (branch === undefined || branch === r.branch) && (path === undefined || path === r.path),
    )
    .map((r) => {
      const base = basename(r.path);
      let name = encodeURIComponent(base);
      for (const c of "!'()*")
        name = name.replaceAll(c, "%" + c.charCodeAt(0).toString(16).toUpperCase());
      if ((names.get(base) ?? 0) > 1) name += "~" + hash(r.path).slice(0, 12);
      return { ...r, name, reason: reason(ctx, r, parents, protectedPaths) };
    });
}
