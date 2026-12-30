import { statSync } from "node:fs";

import { pyRepr, runGit, spawnTextExec } from "../../core/entry.ts";
import { splitLines, strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { floatRepr, PyFloat, PyInt } from "../landing/forge/py-json.ts";
import { mayColourUsage } from "../shared/help.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";

export { createNumberSnapshot, prodRemoteValue } from "./remote-value.ts";

type Env = Readonly<Record<string, string | undefined>>;
type Git = (...args: string[]) => string | undefined;
export type LandedProof = { ok: true; line: string } | { ok: false; line: string; action: string };
const sha = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);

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

function pyScalar(value: unknown): string {
  if (typeof value === "string") return pyRepr(value);
  if (typeof value === "boolean") return value ? "True" : "False";
  if (value instanceof PyFloat) return floatRepr(value.value);
  if (value instanceof PyInt) return String(value);
  if (typeof value === "number") {
    if (Number.isSafeInteger(value)) return String(value);
    if (!Number.isInteger(value)) return floatRepr(value);
    return deferNow("prod-check unsafe integer needs exact digits");
  }
  if (value === null) return "None";
  if (Array.isArray(value)) return `[${value.map(pyScalar).join(", ")}]`;
  if (value instanceof Map) {
    const entries: string[] = [];
    value.forEach((v, k) => {
      entries.push(`${pyScalar(k)}: ${pyScalar(v)}`);
    });
    return `{${entries.join(", ")}}`;
  }
  return deferNow("prod-check landed verification may write gate telemetry");
}

function landedRemote(
  cliRemote: string | undefined,
  policyRemote: string | undefined,
  preferenceRemote: unknown,
): { remote: unknown; line: string } {
  const remote = cliRemote ?? policyRemote ?? preferenceRemote ?? "origin";
  const source =
    cliRemote !== undefined
      ? "--remote"
      : policyRemote !== undefined
        ? "Prod-remote"
        : preferenceRemote !== undefined && preferenceRemote !== null
          ? "preferences.prod_remote"
          : "default";
  const label = typeof remote === "string" ? remote : pyScalar(remote);
  return { remote, line: `remote: ${label} (source: ${source})` };
}

function missingDefaultAction(git: Git, remote: string, remoteList: string): string {
  const shown = shellQuote(remote);
  const fetchSpecs = git("config", "--get-all", `remote.${remote}.fetch`);
  const singleBranch =
    fetchSpecs !== undefined &&
    strip(fetchSpecs) !== "" &&
    !splitLines(fetchSpecs).some((spec) => spec.split(":", 1)[0]?.includes("*") === true);
  if (singleBranch)
    return `remotes: ${remoteList}; run git remote set-branches --add ${shown} '*' && git fetch ${shown}, then git remote set-head ${shown} --auto; rerun the same prod-check with --remote ${shown}`;
  return `remotes: ${remoteList}; run git remote set-head ${shown} --auto; rerun the same prod-check with --remote ${shown}`;
}

function reviewCommit(git: Git, revision: string): string | undefined {
  const rev = revision === "HEAD" ? revision : revision.toLowerCase();
  if (rev !== "HEAD" && !sha.test(rev)) return undefined;
  const out = git(
    "--no-replace-objects",
    "rev-parse",
    "--verify",
    "--end-of-options",
    rev + "^{commit}",
  );
  const commit = strip(out ?? "");
  return sha.test(commit) && (rev === "HEAD" || rev === commit) ? commit : undefined;
}

/** These probes use fetched objects only. Every failure holds as `landed-unverified` with telemetry. */
export function verifiedRemote(
  cwd: string,
  env: Env,
  revision: string,
  cliRemote: string | undefined,
  policyRemote: string | undefined,
  preferenceRemote: unknown,
): LandedProof {
  const { remote, line } = landedRemote(cliRemote, policyRemote, preferenceRemote);
  const fail = (action: string): LandedProof => ({ ok: false, line, action });
  const git: Git = (...args) => {
    const result = runGit(spawnTextExec, args, {
      cwd,
      env: { ...env, GIT_NO_LAZY_FETCH: "1" },
      keepEnv: ["GIT_*"],
    });
    return result.code === 0 ? result.stdout : undefined;
  };
  if (strip(git("rev-parse", "--is-inside-work-tree") ?? "") !== "true")
    return fail("pass a Git checkout containing the landed commit with --repo");
  const remotes = splitLines(git("remote") ?? "");
  if (remotes.length === 0)
    return fail(
      `remote ${pyScalar(remote)} unavailable; run git remote -v, then add it with git remote add <name> <url> or rerun the same prod-check with --remote <name>`,
    );
  const remoteList = remotes.map(shellQuote).join(", ");
  if (typeof remote !== "string" || !remotes.includes(remote))
    return fail(
      `remote ${pyScalar(remote)} unavailable; remotes: ${remoteList}; run git remote -v, then rerun the same prod-check with --remote <name>`,
    );
  const prefix = `refs/remotes/${remote}/`;
  const head = prefix + "HEAD";
  const tipRef = strip(git("symbolic-ref", "--quiet", head) ?? "");
  const tip =
    tipRef.startsWith(prefix) && tipRef !== head
      ? strip(git("--no-replace-objects", "rev-parse", "--verify", tipRef + "^{commit}") ?? "")
      : "";
  if (!sha.test(tip)) return fail(missingDefaultAction(git, remote, remoteList));
  const commit = reviewCommit(git, revision);
  if (
    commit !== undefined &&
    git("--no-replace-objects", "merge-base", "--is-ancestor", commit, tip) !== undefined
  )
    return { ok: true, line };
  const shallow = strip(git("rev-parse", "--is-shallow-repository") ?? "");
  return fail(
    shallow === "true"
      ? "run git fetch --unshallow (or deepen the clone), then rerun with --revision set to the commit that landed on the default branch"
      : `run git fetch ${shellQuote(remote)}, then rerun with --revision set to the commit that landed on the default branch`,
  );
}
