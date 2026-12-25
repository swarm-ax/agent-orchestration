// #617 P4b: `repo_name_log` (orch_identity_locality_io.py) and `checkout_identity`
// (orch_repo_identity.py), reusing `policy-at-commit.ts`.
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { GitResult } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { aliasRepo, repoKey, type Aliases } from "../landing/identity.ts";
import { projectRepoName, repoNameAtCommit } from "./policy-at-commit.ts";
import type { Git } from "./refs.ts";
import { pySplit } from "./report-text.ts";

export type CheckoutIdentityOptions = {
  readonly baseTip: string | null;
  readonly aliases: Aliases;
  readonly includeInferred?: boolean;
  readonly revision?: string;
};
export type CheckoutIdentity = { readonly names: Set<string>; readonly inferred: Set<string> };

const SUSPICIOUS = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`,
  "i",
);
const SCP_PREFIX = pythonRegex(String.raw`^[^/\\]+?:(?![/\\])`);

/** `orch_identity_locality_io.repo_name_log`. */
export const repoNameLog = (git: Git, revisions: readonly string[]): GitResult =>
  git([
    "log",
    "-G",
    "Repo-name",
    "--format=%H %P",
    ...revisions,
    "--",
    ".agents/orchestration.md",
    "AGENTS.md",
  ]);

function addInferred(raw: string, aliases: Aliases, inferred: Set<string>): void {
  const keyed = raw === "" ? "" : repoKey(raw);
  const name = keyed.endsWith(".git") ? keyed.slice(0, -4) : keyed;
  if (name !== "" && (aliases.has(name) || (name !== "unknown" && !SUSPICIOUS.test(name))))
    inferred.add(aliasRepo(name, aliases) ?? name);
}

function collectInferred(repoDir: string, git: Git, aliases: Aliases, inferred: Set<string>): void {
  const remote = git(["config", "--get", "remote.origin.url"]);
  if (remote.code === 0) {
    const raw = remote.stdout.trim();
    try {
      const path = raw.includes("://") ? new URL(raw).pathname : raw.replace(SCP_PREFIX, "");
      addInferred(decodeURIComponent(path), aliases, inferred);
    } catch {
      // Unparseable remote URL infers nothing.
    }
  }
  const common = git(["rev-parse", "--git-common-dir"]);
  if (common.code !== 0) return;
  try {
    const path = realpathSync(join(repoDir, common.stdout.trim()));
    addInferred(basename(path).startsWith(".") ? dirname(path) : path, aliases, inferred);
  } catch {
    // Missing common dir infers nothing.
  }
}

/** `orch_repo_identity.checkout_identity`: declared names from policy history (+ optional inferred). */
export function checkoutIdentity(
  repoDir: string,
  options: CheckoutIdentityOptions,
  git: Git = checkoutGit({ cwd: repoDir, env: process.env }),
): CheckoutIdentity {
  const { aliases, baseTip, includeInferred = false, revision = "HEAD" } = options;
  const names = new Set<string>();
  const inferred = new Set<string>();
  const add = (name: string | undefined): void => {
    if (name !== undefined && name !== "")
      names.add(aliasRepo(repoKey(name), aliases) ?? repoKey(name));
  };
  add(projectRepoName(repoDir));
  let undeclared = false;
  if (includeInferred)
    try {
      undeclared = repoNameAtCommit(repoDir, "HEAD", git) === undefined;
    } catch (error) {
      if (!(error instanceof PyValueError)) throw error;
    }
  const revisions = baseTip !== null && baseTip !== "" ? [revision, baseTip] : [revision];
  const log = repoNameLog(git, revisions);
  if (log.code === 0)
    for (const commit of new Set(pySplit(log.stdout))) {
      const name = repoNameAtCommit(repoDir, commit, git);
      add(name);
      undeclared = undeclared || name === undefined;
    }
  if (includeInferred && undeclared) collectInferred(repoDir, git, aliases, inferred);
  return { names, inferred };
}
