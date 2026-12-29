import { resolve } from "node:path";

import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import { GIT_TIMEOUT_CODE, spawnTextExec, type Policy } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { policyAtCommit } from "../review/policy-at-commit.ts";
import { reviewCommit, reviewGit, type Git } from "../review/refs.ts";
import { handled, type CommandResult } from "../shared/result.ts";
import { hasSteeringEnv, requirePlainAssets } from "./deferred-guards.ts";

const LANDING_BAD_SHA = "action: hold landing; pass fetched commit SHAs with --base and --head";
const LANDING_NO_POLICY =
  "action: hold landing; configure Retro lanes and Retro land in the trusted base, then rerun retro-check --landing-lane";

const PROMISOR = String.raw`^(extensions\.partialclone|remote\..*\.promisor)$`;

const EOL = pythonRegex(String.raw`\n\Z`);
const PADDED = pythonRegex(String.raw`^\s|\s\Z`);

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

function basePolicy(root: string, base: string, git: Git): Policy | CommandResult {
  if (git(["rev-parse", "--show-prefix"]).stdout !== "\n") deferNow("not at the checkout root");
  const bounded: Git = (args) => {
    const result = git(args);
    if (result.code === GIT_TIMEOUT_CODE) deferNow("git timed out");
    return result;
  };
  try {
    return policyAtCommit(root, base, bounded);
  } catch (error) {
    if (!(error instanceof PyValueError)) throw error;
    if (git(["config", "--get-regexp", PROMISOR]).code !== 1) deferNow("partial clone");
    return handled(3, [
      `error: cannot verify the final retro lane (${error.message})`,
      `action: hold landing; ${error.message}`,
    ]);
  }
}

export function runLandingLane(argv: readonly string[], env: RetroEnv): CommandResult {
  const flags = parseFlags(LANDING_SPEC, argv);
  if (!flags.has("--landing-lane")) deferNow("not a landing lane check");
  if (hasSteeringEnv(env.env)) deferNow("steering variable");
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  const assetsPath = resolve(env.cwd, env.assetsPath);
  const repo = flagText(flags, "--repo") ?? "";
  requirePlainAssets(assetsPath, repo);
  const rawRoot = flagText(flags, "--repo-dir");
  if (rawRoot !== undefined && rawRoot.startsWith("~")) deferNow("repo-dir needs tilde expansion");
  const root = resolve(env.cwd, rawRoot ?? env.cwd);
  const gitEnv = {
    ...env.env,
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const git = reviewGit(spawnTextExec, { cwd: root, env: gitEnv, keepEnv: Object.keys(gitEnv) });
  const top = git(["rev-parse", "--show-toplevel"]).stdout.replace(EOL, "");
  if (PADDED.test(top)) deferNow("checkout root with edge whitespace");
  const baseArg = flagText(flags, "--base");
  const headArg = flagText(flags, "--head");
  const base = reviewCommit(git, baseArg);
  const head = reviewCommit(git, headArg);
  if (base === undefined || head === undefined || baseArg === "HEAD" || headArg === "HEAD")
    return handled(3, [LANDING_BAD_SHA]);
  const policy = basePolicy(root, base, git);
  if ("status" in policy) return policy;
  if (policy.errors.length > 0) deferNow("trusted base policy has errors");
  if (
    policy.fields.has("Retro lanes") ||
    policy.invalidFields.has("Retro lanes") ||
    policy.invalidFields.has("Retro")
  )
    deferNow("trusted base configures or invalidates retro lanes");
  return handled(3, [LANDING_NO_POLICY]);
}
