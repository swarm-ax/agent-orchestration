import { statSync } from "node:fs";

import { runGit, spawnTextExec } from "../../core/entry.ts";
import { splitLines, strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { mayColourUsage } from "../shared/help.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";

type Env = Readonly<Record<string, string | undefined>>;
export type LandedProof = { ok: true; line: string } | { ok: false; line: string; action: string };
const sha = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
const remoteName = pythonRegex(String.raw`^[A-Za-z0-9_][A-Za-z0-9_.-]*\Z`);
const fail = (): never => deferNow("prod-check landed verification may write gate telemetry");

export function ledgerRefusal(unknown: readonly string[], env: Env): CommandResult {
  if (mayColourUsage(env)) deferNow("prod-check --ledger needs argparse");
  const help = ["python3", skillFile("scripts/orch.py"), "prod-check", "--help"]
    .map(shellQuote)
    .join(" ");
  const stderr = `usage: orch.py [-h] <command> ...\norch.py: error: unrecognized arguments: ${unknown.join(" ")}\nsee ${help} for supported flags\n`;
  return handled(2, [], stderr);
}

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
): LandedProof {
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
  const line = `remote: ${remote} (source: ${source})`;
  if (git("--no-replace-objects", "merge-base", "--is-ancestor", commit, tip) === undefined) {
    const shallow = strip(git("rev-parse", "--is-shallow-repository") ?? "");
    const action =
      shallow === "true"
        ? "run git fetch --unshallow (or deepen the clone), then rerun with --revision set to the commit that landed on the default branch"
        : `run git fetch ${shellQuote(remote)}, then rerun with --revision set to the commit that landed on the default branch`;
    return { ok: false, line, action };
  }
  return { ok: true, line };
}
