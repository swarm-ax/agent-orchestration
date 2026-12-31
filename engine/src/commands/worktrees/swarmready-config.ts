/**
 * The private files one `swarmready` run reads: the user's preferences merged with the effective
 * policy, and the ownership source (`orch worktrees ownership`).
 */
import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

import { runGit } from "../../core/git-exec.ts";
import { spawnTextExec } from "../../core/git-text.ts";
import { writeStaged } from "../../installer/files.ts";
import { skillFile } from "../../skill-dir.ts";
import {
  exportTimeoutMs,
  printedPath,
  repository,
  sessionsCommandEnv,
  trustedOrigin,
} from "./ownership-source.ts";
import type { RetireRequest } from "./swarmready-call.ts";
import type { WorktreePolicy } from "./worktree-policy.ts";

/** A 0700 directory for one run's private files. The caller removes it. */
export const createScratch = (): string => fs.mkdtempSync(join(tmpdir(), "ao-swarmready-"));

const configMaxBytes = 65_536;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type Registered = {
  /** The checkout, the git common directory and every registered worktree. */
  roots: string[];
  /** Whether a registration has a path or branch that is not UTF-8. */
  nonUtf8: boolean;
  /** Each checked-out branch's path. */
  branches: Map<string, string>;
};

/** What git registers for the repository. It throws, so nothing is retired unlisted. */
export function registered(root: string, env: NodeJS.ProcessEnv): Registered {
  const git = (...args: string[]) => {
    const result = runGit(spawnTextExec, args, { cwd: root, env });
    if (result.code !== 0) throw new Error(`git ${args[0]} failed`);
    return result;
  };
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  const roots = [root, printedPath(common.stdoutBytes)];
  const branches = new Map<string, string>();
  let checkout = "";
  let nonUtf8 = false;
  const listing = git("worktree", "list", "--porcelain", "-z").stdoutBytes;
  for (let start = 0, end = 0; end < listing.length; end++) {
    if (listing[end] !== 0) continue;
    const bytes = listing.subarray(start, end);
    start = end + 1;
    let field: string;
    try {
      field = utf8.decode(bytes);
    } catch {
      nonUtf8 = true;
      continue;
    }
    if (field.startsWith("worktree ")) roots.push((checkout = field.slice("worktree ".length)));
    if (field.startsWith("branch refs/heads/"))
      branches.set(field.slice("branch refs/heads/".length), checkout);
  }
  return { roots, nonUtf8, branches };
}

/** `path` with the symlinks of its existing part resolved. */
function canonical(path: string): string {
  if (fs.lstatSync(path, { throwIfNoEntry: false }) !== undefined) return fs.realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(canonical(parent), path.slice(parent.length));
}

function within(path: string, roots: string[]): boolean {
  return roots.some((root) => path === root || path.startsWith(root + sep));
}

/**
 * Whether the opened file sits under one of `roots`, by device and inode, as `swarmready` decides
 * it: another spelling of a directory (APFS letter case) passes a text comparison. Node has no
 * `F_GETPATH`, so a name that no longer reaches the opened file counts as held.
 */
function heldBy(path: string, opened: fs.Stats, roots: string[]): boolean {
  const identity = (info: fs.Stats) => `${info.dev}:${info.ino}`;
  const excluded = new Set<string>();
  for (const root of roots) {
    const info = fs.statSync(root, { throwIfNoEntry: false });
    if (info !== undefined) excluded.add(identity(info));
  }
  let at = fs.realpathSync(path);
  if (identity(fs.lstatSync(at)) !== identity(opened)) return true;
  while (dirname(at) !== at) {
    at = dirname(at);
    if (excluded.has(identity(fs.statSync(at)))) return true;
  }
  return false;
}

/** Reads the file through one descriptor, so what is checked is what is read. */
function trustedBytes(path: string, roots: string[]): Uint8Array | undefined {
  const reject = () => new Error(`fix or remove ${path}`);
  const listed = fs.lstatSync(path, { throwIfNoEntry: false });
  if (listed === undefined) return undefined;
  const safe = (info: fs.Stats) =>
    info.isFile() &&
    info.uid === process.getuid?.() &&
    (info.mode & 0o022) === 0 &&
    info.size <= configMaxBytes;
  if (!safe(listed)) throw reject();
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(path, flags);
  try {
    const opened = fs.fstatSync(fd);
    const same = opened.dev === listed.dev && opened.ino === listed.ino;
    if (!safe(opened) || !same || opened.nlink !== 1) throw reject();
    // The host, not the requested platform: only a real Linux has procfs.
    if (process.platform === "linux" && within(fs.readlinkSync(`/proc/self/fd/${fd}`), roots))
      throw reject();
    if (heldBy(path, opened, roots)) throw reject();
    const bytes = fs.readFileSync(fd);
    if (bytes.length > configMaxBytes) throw reject();
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The user's own `swarmready` preferences, which `--user-config` would otherwise replace. A file
 * `swarmready` would reject is rejected here too, so a copy never makes it trusted.
 */
export function userPreferences(
  env: NodeJS.ProcessEnv,
  excluded: string[],
): Record<string, unknown> {
  const xdg = env.XDG_CONFIG_HOME ?? "";
  const home = env.HOME ?? "";
  const base = xdg === "" ? join(home === "" ? homedir() : home, ".config") : xdg;
  const path = join(base, "swarmready", "worktree.json");
  const reject = () => new Error(`fix or remove ${path}`);
  if (!isAbsolute(base)) throw reject();
  const roots = excluded.flatMap((root) => [resolve(root), canonical(resolve(root))]);
  if (within(path, roots) || within(join(canonical(dirname(path)), "worktree.json"), roots))
    throw new Error(`move ${path} outside the repository and its worktrees`);
  const bytes = trustedBytes(path, roots);
  if (bytes === undefined) return {};
  let found: unknown;
  try {
    found = JSON.parse(utf8.decode(bytes));
  } catch {
    throw reject();
  }
  if (typeof found !== "object" || found === null || Array.isArray(found)) throw reject();
  const user = found as Record<string, unknown>;
  const known = [undefined, "advise", "auto", "off"].includes(user.retire as string | undefined);
  if (!known || !["undefined", "boolean"].includes(typeof user.autoRetireEnabled)) throw reject();
  // The private copy overwrites this key on macOS, which would hide a value swarmready rejects.
  const visibility = user.darwinProcessVisibility;
  if (visibility !== undefined && visibility !== "same-uid-visible") throw reject();
  return user;
}

function defaultBranch(root: string, env: NodeJS.ProcessEnv): string | undefined {
  const args = ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"];
  const result = runGit(spawnTextExec, args, { cwd: root, env });
  if (result.code !== 0) return undefined;
  const name = result.stdout.trim();
  return name.startsWith("origin/") ? name.slice("origin/".length) : name;
}

/** Room for a lookup and its one reread (four exports), inside the retirement call's limit. */
function ownershipTimeoutMs(request: RetireRequest, env: NodeJS.ProcessEnv): number {
  if (env[sessionsCommandEnv] === undefined) return 30_000;
  const limit = request.mode === "auto" ? 90_000 : 300_000;
  return Math.min(4 * exportTimeoutMs(env) + 30_000, limit);
}

/**
 * `swarmready` drops the ownership command's stderr, so `sh` keeps it in the file `$1`. Only the
 * first run that writes is kept: a later run is a retry.
 */
const keepStderr = 'f=$1; shift; if [ -s "$f" ]; then exec "$@" 2>/dev/null; fi; exec "$@" 2>"$f"';

/** Writes the two private config files into `dir` and returns their CLI flags. */
export function configure(
  dir: string,
  root: string,
  policy: WorktreePolicy,
  request: RetireRequest,
  env: NodeJS.ProcessEnv,
  user: Record<string, unknown>,
): { common: string[]; retireArgs: string[]; ownershipErrors: string } {
  const write = (name: string, value: object) => {
    const path = join(dir, name);
    writeStaged(path, JSON.stringify(value) + "\n", 0o600);
    return path;
  };
  const auto = policy.retire === "auto";
  const { linuxProcessVisibility, ...preferences } = user;
  // Swarmready expects the exact opt-in or an absent key for strict visibility.
  const linuxOptIn = linuxProcessVisibility === "same-uid-visible";
  const userConfig = write("user.json", {
    ...preferences,
    ...(linuxOptIn ? { linuxProcessVisibility } : {}),
    retire: auto ? "auto" : "advise",
    autoRetireEnabled: auto && user.autoRetireEnabled !== false,
    ...(request.platform === "darwin" ? { darwinProcessVisibility: "same-uid-visible" } : {}),
  });
  const sessions =
    request.sessionsFile === undefined ? [] : ["--sessions-file", resolve(request.sessionsFile)];
  const ownershipErrors = join(dir, "ownership.stderr");
  const ownership = write("ownership.json", {
    repo: repository(root),
    requiredSources: [
      "plans",
      "ledger",
      ...(sessions.length > 0 || env[sessionsCommandEnv] !== undefined ? ["sessions"] : []),
    ],
    maxAgeMs: 15 * 60_000,
    command: [
      "/bin/sh",
      "-c",
      keepStderr,
      "sh",
      ownershipErrors,
      skillFile("scripts/orch"),
      "worktrees",
      "ownership",
      "--repo-dir",
      "{repo-dir}",
      ...sessions,
      "--json",
    ],
    timeoutMs: ownershipTimeoutMs(request, env),
  });
  const common = ["--ownership", ownership, "--min-idle-hours", String(policy.minIdleHours)];
  const origin = trustedOrigin(root, env);
  if (origin === undefined) common.push("--remote-reachability", "local-tracking");
  else
    common.push("--remote-reachability", "trusted-remote", "--trusted-remote", `origin=${origin}`);
  const branch = request.defaultBranch ?? defaultBranch(root, env);
  if (branch !== undefined) common.push("--default-branch", branch);
  if (request.githubRepo !== undefined) common.push("--github-repo", request.githubRepo);
  const retireArgs = ["--user-config", userConfig];
  // Swarmready only supports this opt-in for previews and explicit path retirement.
  if (request.platform === "linux" && request.mode === "manual" && linuxOptIn)
    retireArgs.push("--process-visibility", "same-uid-visible");
  return { common, retireArgs, ownershipErrors };
}
