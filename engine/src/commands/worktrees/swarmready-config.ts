/**
 * The private files one `swarmready` run reads: the user's preferences merged with the effective
 * policy, and the ownership source (`orch worktrees ownership`).
 */
import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { runGit } from "../../core/git-exec.ts";
import { spawnTextExec } from "../../core/git-text.ts";
import { writeStaged } from "../../installer/files.ts";
import { skillFile } from "../../skill-dir.ts";
import { repository } from "./ownership.ts";
import type { RetireRequest } from "./swarmready-call.ts";
import type { WorktreePolicy } from "./worktree-policy.ts";

/** A 0700 directory for one run's private files. The caller removes it. */
export const createScratch = (): string => fs.mkdtempSync(join(tmpdir(), "ao-swarmready-"));

/**
 * The user's own `swarmready` preferences, which `--user-config` would otherwise replace. A file
 * `swarmready` would reject is rejected here too, so a copy never makes it trusted.
 */
export function userPreferences(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const xdg = env.XDG_CONFIG_HOME ?? "";
  const home = env.HOME ?? "";
  const base = xdg === "" ? join(home === "" ? homedir() : home, ".config") : xdg;
  const path = join(base, "swarmready", "worktree.json");
  const reject = () => new Error(`fix or remove ${path}`);
  if (!isAbsolute(base)) throw reject();
  const info = fs.lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined) return {};
  const owned = info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o022) === 0;
  if (!owned || info.size > 65536) throw reject();
  let found: unknown;
  try {
    found = JSON.parse(fs.readFileSync(path, "utf8"));
  } catch {
    throw reject();
  }
  if (typeof found !== "object" || found === null || Array.isArray(found)) throw reject();
  const user = found as Record<string, unknown>;
  const known = [undefined, "advise", "auto", "off"].includes(user.retire as string | undefined);
  if (!known || !["undefined", "boolean"].includes(typeof user.autoRetireEnabled)) throw reject();
  return user;
}

function defaultBranch(root: string, env: NodeJS.ProcessEnv): string | undefined {
  const args = ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"];
  const result = runGit(spawnTextExec, args, { cwd: root, env });
  if (result.code !== 0) return undefined;
  const name = result.stdout.trim();
  return name.startsWith("origin/") ? name.slice("origin/".length) : name;
}

/** Writes the two private config files into `dir` and returns the flags every call shares. */
export function configure(
  dir: string,
  root: string,
  policy: WorktreePolicy,
  request: RetireRequest,
  env: NodeJS.ProcessEnv,
  user: Record<string, unknown>,
): { common: string[]; userConfig: string } {
  const write = (name: string, value: object) => {
    const path = join(dir, name);
    writeStaged(path, JSON.stringify(value) + "\n", 0o600);
    return path;
  };
  const auto = policy.retire === "auto";
  const userConfig = write("user.json", {
    ...user,
    retire: auto ? "auto" : "advise",
    autoRetireEnabled: auto && user.autoRetireEnabled !== false,
    ...(request.platform === "darwin" ? { darwinProcessVisibility: "same-uid-visible" } : {}),
  });
  const sessions =
    request.sessionsFile === undefined ? [] : ["--sessions-file", resolve(request.sessionsFile)];
  const ownership = write("ownership.json", {
    repo: repository(root),
    requiredSources: ["plans", "ledger", ...(sessions.length > 0 ? ["sessions"] : [])],
    maxAgeMs: 15 * 60_000,
    command: [
      skillFile("scripts/orch"),
      "worktrees",
      "ownership",
      "--repo-dir",
      "{repo-dir}",
      ...sessions,
      "--json",
    ],
    timeoutMs: 30_000,
  });
  const common = ["--ownership", ownership, "--min-idle-hours", String(policy.minIdleHours)];
  common.push("--remote-reachability", "local-tracking");
  const branch = request.defaultBranch ?? defaultBranch(root, env);
  if (branch !== undefined) common.push("--default-branch", branch);
  if (request.githubRepo !== undefined) common.push("--github-repo", request.githubRepo);
  return { common, userConfig };
}
