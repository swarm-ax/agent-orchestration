// #617 P4b: `repo_name_log` and `checkout_identity`, reusing `policy-at-commit.ts`.
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import type { GitResult } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { aliasRepo, repoKey, type Aliases } from "../landing/identity.ts";
import { projectRepoName, repoNameAtCommit } from "./policy-at-commit.ts";
import type { Git } from "./refs.ts";
import { pySplit } from "./report-text.ts";

export type CheckoutIdentityOptions = {
  baseTip: string | null;
  aliases: Aliases;
  includeInferred?: boolean;
  revision?: string;
};
const BAD = pythonRegex(String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`, "i");
const SCP = pythonRegex(String.raw`^[^/\\]+?:(?![/\\])`);
const PCT = pythonRegex(String.raw`(?:%[0-9A-Fa-f]{2})+`);
const QUERY = pythonRegex(String.raw`[?#]`);
const lossy = new TextDecoder("utf-8", { fatal: false });
const LOG_ARGS = ["log", "-G", "Repo-name", "--format=%H %P"];
export const repoNameLog = (git: Git, revs: readonly string[]): GitResult =>
  git([...LOG_ARGS, ...revs, "--", ".agents/orchestration.md", "AGENTS.md"]);

const pct = (r: string) =>
  lossy.decode(
    Uint8Array.from({ length: r.length / 3 }, (_, i) =>
      Number.parseInt(r.slice(i * 3 + 1, i * 3 + 3), 16),
    ),
  );
function remotePath(raw: string): string {
  const sep = raw.indexOf("://");
  const body = sep < 0 ? raw.replace(SCP, "") : (raw.slice(sep + 3).split(QUERY, 1)[0] ?? "");
  const slash = sep < 0 ? 0 : body.indexOf("/");
  return slash < 0 ? "" : body.slice(slash).replace(PCT, pct);
}

function collectInferred(dir: string, git: Git, aliases: Aliases, out: Set<string>): void {
  const add = (raw: string) => {
    const key = raw === "" ? "" : repoKey(raw);
    const name = key.endsWith(".git") ? key.slice(0, -4) : key;
    if (name && (aliases.has(name) || (name !== "unknown" && !BAD.test(name))))
      out.add(aliasRepo(name, aliases) ?? name);
  };
  const remote = git(["config", "--get", "remote.origin.url"]);
  if (remote.code === 0) add(remotePath(remote.stdout.trim()));
  const common = git(["rev-parse", "--git-common-dir"]);
  if (common.code !== 0) return;
  try {
    const p = realpathSync(resolve(realpathSync(dir), common.stdout.trim()));
    add(basename(p).startsWith(".") ? dirname(p) : p);
  } catch {
    // Missing common dir infers nothing.
  }
}

export function checkoutIdentity(
  dir: string,
  opts: CheckoutIdentityOptions,
  given?: Git,
): { names: Set<string>; inferred: Set<string> } {
  const git = given ?? checkoutGit({ cwd: dir, env: process.env });
  const { aliases, baseTip, includeInferred = false, revision = "HEAD" } = opts;
  const [names, inferred] = [new Set<string>(), new Set<string>()];
  const add = (n: string | undefined) =>
    n !== undefined && n !== "" && names.add(aliasRepo(repoKey(n), aliases) ?? repoKey(n));
  add(projectRepoName(dir));
  let undeclared = false;
  if (includeInferred)
    try {
      undeclared = repoNameAtCommit(dir, "HEAD", git) === undefined;
    } catch (e) {
      if (!(e instanceof PyValueError)) throw e;
    }
  const log = repoNameLog(
    git,
    baseTip !== null && baseTip !== "" ? [revision, baseTip] : [revision],
  );
  if (log.code === 0)
    for (const c of new Set(pySplit(log.stdout))) {
      const name = repoNameAtCommit(dir, c, git);
      add(name);
      undeclared ||= name === undefined;
    }
  if (includeInferred && undeclared) collectInferred(dir, git, aliases, inferred);
  return { names, inferred };
}
