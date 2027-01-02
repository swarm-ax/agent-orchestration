import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { isSha, redact } from "./git-ops.ts";

export type MergeBasePull = {
  number: number;
  baseRef: string;
  baseSha: string;
  headSha: string;
};

export type MergeBaseCheckResult =
  | { status: "ok"; base: string; baseRef: string }
  | { status: "skipped"; reason: string }
  | { status: "refused"; lines: string[] };

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const PARENT_GIT_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"] as const;

const shellWord = (value: string) =>
  /^[\w./:-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

const isSafeRef = (ref: string) =>
  ref.length > 0 && !ref.startsWith("-") && !ref.includes("..") && !/[\s\0~^:?*[\\]/u.test(ref);

function safeEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of PARENT_GIT_VARS) delete env[key];
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["GIT_NO_LAZY_FETCH"] = "1";
  env["GIT_OPTIONAL_LOCKS"] = "0";
  return env;
}

function runGit(dir: string, args: string[], env?: NodeJS.ProcessEnv) {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    env: safeEnv(env),
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  };
}

function hasLocalCommit(dir: string, spec: string, env?: NodeJS.ProcessEnv): boolean {
  const res = runGit(dir, ["cat-file", "-e", `${spec}^{commit}`], env);
  return res.status === 0 && res.error === undefined;
}

function resolveLocalBase(
  dir: string,
  pull: MergeBasePull,
  env?: NodeJS.ProcessEnv,
): { commit: string; label: string } | { skipped: string } {
  const tracking = `refs/remotes/origin/${pull.baseRef}`;
  if (isSafeRef(pull.baseRef) && hasLocalCommit(dir, tracking, env)) {
    const rev = runGit(dir, ["rev-parse", "--verify", `${tracking}^{commit}`], env);
    const sha = rev.stdout.trim();
    if (rev.status === 0 && isSha(sha)) {
      return { commit: sha, label: `origin/${pull.baseRef}` };
    }
  }
  if (isSha(pull.baseSha) && hasLocalCommit(dir, pull.baseSha, env)) {
    return { commit: pull.baseSha, label: `${pull.baseSha.slice(0, 12)} (${pull.baseRef})` };
  }
  return {
    skipped: `base ref origin/${pull.baseRef} and ${pull.baseSha.slice(0, 12)} not available locally`,
  };
}

function fixCommand(baseRef: string): string {
  const arg = shellWord(baseRef);
  return `git fetch origin ${arg} && git rebase origin/${arg} && git push --force-with-lease`;
}

/**
 * Fast local `git merge-base --all` pre-check before `enqueue` mutates GitHub labels.
 * Never triggers implicit network fetches (e.g. on partial clones).
 */
export function checkUniqueMergeBase(
  repoDir: string,
  pull: MergeBasePull,
  env?: NodeJS.ProcessEnv,
): MergeBaseCheckResult {
  const dir = resolve(repoDir);
  const repoProbe = runGit(dir, ["rev-parse", "--git-dir"], env);
  if (repoProbe.status !== 0 || repoProbe.error !== undefined) {
    return { status: "skipped", reason: "not a git repository" };
  }
  if (!isSha(pull.headSha) || !hasLocalCommit(dir, pull.headSha, env)) {
    return {
      status: "skipped",
      reason: `head commit ${pull.headSha.slice(0, 12)} not available locally`,
    };
  }
  const target = resolveLocalBase(dir, pull, env);
  if ("skipped" in target) return { status: "skipped", reason: target.skipped };

  const res = runGit(dir, ["merge-base", "--all", target.commit, pull.headSha], env);
  if (res.status === 0 && res.error === undefined) {
    const bases = [
      ...new Set(
        res.stdout
          .trim()
          .split(/\r?\n/u)
          .filter((line) => line !== ""),
      ),
    ];
    if (bases.length === 1 && bases[0] !== undefined && isSha(bases[0])) {
      return { status: "ok", base: bases[0], baseRef: pull.baseRef };
    }
    if (bases.length > 1) {
      const shortBases = bases.map((sha) => sha.slice(0, 12)).join(", ");
      return {
        status: "refused",
        lines: [
          `rejected: #${pull.number} no-unique-merge-base (criss-cross history between ${target.label} and ${pull.headSha.slice(0, 12)}: ${bases.length} merge bases: ${shortBases})`,
          `next: ${fixCommand(pull.baseRef)}`,
        ],
      };
    }
    return {
      status: "refused",
      lines: [
        `rejected: #${pull.number} no-unique-merge-base (unrelated histories between ${target.label} and ${pull.headSha.slice(0, 12)}: 0 merge bases)`,
        `next: verify PR base branch '${pull.baseRef}' or run ${fixCommand(pull.baseRef)}`,
      ],
    };
  }
  if (res.status === 1 && res.error === undefined) {
    return {
      status: "refused",
      lines: [
        `rejected: #${pull.number} no-unique-merge-base (unrelated histories between ${target.label} and ${pull.headSha.slice(0, 12)}: 0 merge bases)`,
        `next: verify PR base branch '${pull.baseRef}' or run ${fixCommand(pull.baseRef)}`,
      ],
    };
  }
  const raw =
    res.stderr !== "" ? res.stderr : (res.error?.message ?? `git exited ${String(res.status)}`);
  const detail = redact(raw.trim().split(/\r?\n/u)[0] ?? "git error");
  return { status: "skipped", reason: detail };
}
