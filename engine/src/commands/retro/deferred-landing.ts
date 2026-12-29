import { statSync } from "node:fs";

import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import { spawnTextExec } from "../../core/entry.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { policyAtCommit } from "../review/policy-at-commit.ts";
import { reviewCommit, reviewGit } from "../review/refs.ts";
import { absPath } from "../shared/paths.ts";
import { handled, type CommandResult } from "../shared/result.ts";
import { hasSteeringEnv, requirePlainAssets } from "./deferred-guards.ts";

const LANDING_BAD_SHA = "action: hold landing; pass fetched commit SHAs with --base and --head";
const LANDING_NO_POLICY =
  "action: hold landing; configure Retro lanes and Retro land in the trusted base, then rerun retro-check --landing-lane";
const LANDING_BAD_POLICY_ACTION =
  "action: hold landing; fix or fetch a valid committed repo policy at --base, then rerun retro-check --landing-lane";
const LANDING_BAD_REPO_DIR_ACTION =
  "action: hold landing; pass a readable git checkout with --repo-dir and rerun retro-check --landing-lane";

const LANDING_SPEC: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: {
    "--repo": null,
    "--landing-lane": ["direct", "reviewed-pr", "owner-decision"],
    "--base": null,
    "--head": null,
    "--repo-dir": null,
  },
  switches: [],
  required: ["--repo"],
  exclusive: [],
};

function holdLanding(reason: string, action: string): CommandResult {
  return handled(3, [`error: cannot verify the final retro lane (${reason})`, action]);
}

function isReadableDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readBasePolicy(
  root: string,
  base: string,
  git: ReturnType<typeof reviewGit>,
): ReturnType<typeof policyAtCommit> | CommandResult {
  let policy: ReturnType<typeof policyAtCommit>;
  try {
    policy = policyAtCommit(root, base, git);
  } catch (error) {
    if (error instanceof PyValueError)
      return holdLanding(error.message, `action: hold landing; ${error.message}`);
    throw error;
  }
  if (policy.errors.length > 0)
    return holdLanding(policy.errors[0] ?? "invalid repo policy", LANDING_BAD_POLICY_ACTION);
  return policy;
}

function resolveRepoDir(rawRoot: string | undefined, env: RetroEnv): string | CommandResult {
  const root = rawRoot === undefined ? env.cwd : absPath(rawRoot, env.cwd, env.env?.HOME);
  if (root === undefined || !isReadableDirectory(root))
    return holdLanding(`cannot read --repo-dir ${rawRoot ?? env.cwd}`, LANDING_BAD_REPO_DIR_ACTION);
  return root;
}

export function runLandingLane(argv: readonly string[], env: RetroEnv): CommandResult {
  const flags = parseFlags(LANDING_SPEC, argv);
  if (!flags.has("--landing-lane")) deferNow("not a landing lane check");
  if (hasSteeringEnv(env.env)) deferNow("steering variable");
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  const assetsPath = absPath(env.assetsPath, env.cwd, env.env?.HOME);
  if (assetsPath === undefined) deferNow("assets path needs expansion");
  const repo = flagText(flags, "--repo") ?? "";
  requirePlainAssets(assetsPath, repo);
  const root = resolveRepoDir(flagText(flags, "--repo-dir"), env);
  if (typeof root !== "string") return root;
  const gitEnv = {
    ...env.env,
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const git = reviewGit(spawnTextExec, { cwd: root, env: gitEnv, keepEnv: Object.keys(gitEnv) });
  const baseArg = flagText(flags, "--base");
  const headArg = flagText(flags, "--head");
  const base = reviewCommit(git, baseArg);
  const head = reviewCommit(git, headArg);
  if (base === undefined || head === undefined || baseArg === "HEAD" || headArg === "HEAD")
    return handled(3, [LANDING_BAD_SHA]);
  const policy = readBasePolicy(root, base, git);
  if ("status" in policy) return policy;
  if (
    policy.fields.has("Retro lanes") ||
    policy.invalidFields.has("Retro lanes") ||
    policy.invalidFields.has("Retro")
  )
    deferNow("trusted base configures or invalidates retro lanes");
  return handled(3, [LANDING_NO_POLICY]);
}
