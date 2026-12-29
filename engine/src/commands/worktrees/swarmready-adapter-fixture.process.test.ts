/** A scripted `swarmready` and a scratch repository for the adapter's tests. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { Exec } from "../../core/git-exec.ts";
import { retireWorktrees, type RetireReport } from "./swarmready-adapter.ts";
import type { RetireRequest, SwarmreadyRow } from "./swarmready-call.ts";

export const row = (path: string, extra: Partial<SwarmreadyRow> = {}): SwarmreadyRow => ({
  path,
  branch: null,
  verdict: "keep",
  reason: "dirty",
  ...extra,
});
export const eligible = (path: string): SwarmreadyRow =>
  row(path, { verdict: "retire", reason: "eligible" });
export const retired = (path: string): SwarmreadyRow =>
  row(path, { verdict: "retired", reason: "retired" });

export type Call = {
  args: string[];
  user: Record<string, unknown>;
  ownership: Record<string, unknown>;
};
export type Reply = SwarmreadyRow[] | { status: number; body: string } | "timeout";

type Scratch = { dir: string; repo: string; assetsFile: string; env: NodeJS.ProcessEnv };

export function scratch(t: TestContext, assets = ""): Scratch {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "swarmready-adapter-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const assetsFile = join(dir, "assets.yaml");
  fs.writeFileSync(assetsFile, assets);
  const env = { PATH: process.env.PATH, HOME: dir };
  return { dir, repo, assetsFile, env };
}

type Ran = { report: RetireReport; calls: Call[]; shapes: string[]; repo: string };

/** Runs the adapter against a scripted `swarmready` and records each call. */
export async function run(
  t: TestContext,
  request: Partial<RetireRequest>,
  replies: Reply[] = [],
  assets = "",
  prepare: (repo: string) => void = () => undefined,
): Promise<Ran> {
  const { repo, assetsFile, env } = scratch(t, assets);
  prepare(repo);
  const calls: Call[] = [];
  const temps: string[] = [];
  const exec: Exec = ({ args }) => {
    const value = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    const read = (flag: string) => {
      if (!args.includes(flag)) return {};
      temps.push(value(flag));
      assert.equal(fs.statSync(value(flag)).mode & 0o777, 0o600);
      return JSON.parse(fs.readFileSync(value(flag), "utf8")) as Record<string, unknown>;
    };
    calls.push({ args: [...args], user: read("--user-config"), ownership: read("--ownership") });
    const reply = replies[calls.length - 1] ?? [];
    if (reply === "timeout") return { kind: "timeout" };
    const { status, body } = Array.isArray(reply)
      ? { status: 0, body: JSON.stringify({ data: reply, error: null }) }
      : reply;
    const stdout = Buffer.from(body);
    return { kind: "exit", status, stdout, stderr: Buffer.alloc(0) };
  };
  const report = await retireWorktrees({
    repoDir: repo,
    assetsFile,
    env,
    operation: "retire",
    mode: "manual",
    platform: "linux",
    exec,
    locate: () => Promise.resolve({ ok: true, path: "/bin/swarmready", source: "cache" }),
    ...request,
  });
  for (const path of temps) assert.equal(fs.existsSync(path), false);
  // The command and its subcommand, then what follows the shared flags.
  const shared = [
    "--repo-dir",
    "--ownership",
    "--min-idle-hours",
    "--remote-reachability",
    "--user-config",
  ];
  const own = (arg: string, i: number, args: string[]) =>
    arg !== "--json" && !shared.includes(arg) && !shared.includes(args[i - 1] ?? "");
  const shapes = calls.map(({ args }) => args.filter(own).slice(1).join(" "));
  return { report, calls, shapes, repo };
}

/** Registers a linked worktree by writing its admin files; no git command runs. */
export function register(
  repo: string,
  name: string,
  checkout: Buffer,
  branch = Buffer.from("topic"),
): void {
  const admin = join(repo, ".git", "worktrees", name);
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(join(admin, "commondir"), "../..\n");
  fs.writeFileSync(join(admin, "gitdir"), Buffer.concat([checkout, Buffer.from("/.git\n")]));
  const head = [Buffer.from("ref: refs/heads/"), branch, Buffer.from("\n")];
  fs.writeFileSync(join(admin, "HEAD"), Buffer.concat(head));
}
