import { statSync } from "node:fs";

import { runGit, spawnTextExec } from "../../core/entry.ts";
import { splitLines, strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";

type Env = Readonly<Record<string, string | undefined>>;
const sha = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
const remoteName = pythonRegex(String.raw`^[A-Za-z0-9_][A-Za-z0-9_.-]*\Z`);
const fail = (): never => deferNow("prod-check landed verification may write gate telemetry");

export function rootOf(cwd: string, env: Env): string {
  const result = runGit(spawnTextExec, ["rev-parse", "--show-toplevel"], {
    cwd,
    env,
    keepEnv: ["GIT_*"],
  });
  if (result.code === 128) return cwd;
  const root = strip(result.stdout);
  if (
    result.code !== 0 ||
    !root.startsWith("/") ||
    statSync(root, { throwIfNoEntry: false })?.isDirectory() !== true
  )
    return deferNow("prod-check Git checkout root needs Python");
  return root;
}

function landedRemote(
  cliRemote: string | undefined,
  policyRemote: string | undefined,
  preferenceRemote: unknown,
): { remote: string; source: string } {
  const remote = cliRemote ?? policyRemote ?? preferenceRemote ?? "origin";
  if (typeof remote !== "string" || !remoteName.test(remote)) return fail();
  if (cliRemote !== undefined) return { remote, source: "--remote" };
  if (policyRemote !== undefined) return { remote, source: "Prod-remote" };
  if (preferenceRemote !== undefined && preferenceRemote !== null)
    return { remote, source: "preferences.prod_remote" };
  return { remote, source: "default" };
}

/** These probes use fetched objects only. A failed proof is a Python hold with telemetry. */
export function verifiedRemote(
  cwd: string,
  env: Env,
  revision: string,
  cliRemote: string | undefined,
  policyRemote: string | undefined,
  preferenceRemote: unknown,
): string {
  const { remote, source } = landedRemote(cliRemote, policyRemote, preferenceRemote);
  const rev = revision === "HEAD" ? revision : revision.toLowerCase();
  if (rev !== "HEAD" && !sha.test(rev)) return fail();

  const git = (...args: string[]): string | undefined => {
    const result = runGit(spawnTextExec, args, {
      cwd,
      env: { ...env, GIT_NO_LAZY_FETCH: "1" },
      keepEnv: ["GIT_*"],
    });
    return result.code === 0 ? result.stdout : undefined;
  };
  if (strip(git("rev-parse", "--is-inside-work-tree") ?? "") !== "true") return fail();
  if (!splitLines(git("remote") ?? "").includes(remote)) return fail();

  const prefix = `refs/remotes/${remote}/`;
  const head = prefix + "HEAD";
  const tipRef = strip(git("symbolic-ref", "--quiet", head) ?? "");
  if (!tipRef.startsWith(prefix) || tipRef === head) return fail();

  const tip = strip(
    git("--no-replace-objects", "rev-parse", "--verify", tipRef + "^{commit}") ?? "",
  );
  const commit = strip(
    git("--no-replace-objects", "rev-parse", "--verify", "--end-of-options", rev + "^{commit}") ??
      "",
  );
  if (!sha.test(tip) || !sha.test(commit) || (rev !== "HEAD" && rev !== commit)) return fail();
  if (git("--no-replace-objects", "merge-base", "--is-ancestor", commit, tip) === undefined)
    return fail();
  return `remote: ${remote} (source: ${source})`;
}
