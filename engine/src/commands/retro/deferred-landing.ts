import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import { deferNow, orchWords, type RetroEnv } from "../../commands-retro/types.ts";
import { spawnTextExec } from "../../core/entry.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { policyAtCommit } from "../review/policy-at-commit.ts";
import { reviewCommit, reviewGit, type Git } from "../review/refs.ts";
import { absPath } from "../shared/paths.ts";
import { handled, type CommandResult } from "../shared/result.ts";
import { hasSteeringEnv, isReadableDirectory, requirePlainAssets } from "./deferred-guards.ts";
import {
  changedPaths,
  classifyLandingChanges,
  isValidHighRiskField,
  landingMergeBase,
  maxLane,
  parseRetroLand,
  parseRetroLanes,
  pyPrintable,
  retroDefaultLane,
  retroRiskMatcher,
  retroVerification,
  shellQuote,
  UnclassifiedDiff,
  UndecodablePath,
  type RetroLane,
} from "./landing-lanes.ts";

const LANDING_BAD_SHA = "action: hold landing; pass fetched commit SHAs with --base and --head";
const LANDING_NO_POLICY =
  "action: hold landing; configure Retro lanes and Retro land in the trusted base, then rerun retro-check --landing-lane";
const LANDING_BAD_REPO_DIR_ACTION =
  "action: hold landing; pass a readable git checkout with --repo-dir and rerun retro-check --landing-lane";
const LANDING_NO_MERGE_BASE =
  "fetch enough history to establish a unique merge base and rerun retro-check --landing-lane";
const LANDING_BAD_DIFF =
  "restore access to the committed diff and rerun retro-check --landing-lane";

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

function holdVerify(message: string): CommandResult {
  return holdLanding(message, `action: hold landing; ${message}`);
}

function resolveRepoDir(rawRoot: string | undefined, env: RetroEnv): string | CommandResult {
  const root = rawRoot === undefined ? env.cwd : absPath(rawRoot, env.cwd, env.env?.HOME);
  if (root === undefined || !isReadableDirectory(root))
    return holdLanding(`cannot read --repo-dir ${rawRoot ?? env.cwd}`, LANDING_BAD_REPO_DIR_ACTION);
  return root;
}

function invalidPolicy(
  source: string,
  invalid: readonly string[],
  root: string,
  orch: readonly string[],
): CommandResult {
  const names = invalid.length > 0 ? [...invalid].sort().join(", ") : "unreadable";
  const check = [...orch, "policy", "--check", "--repo", root].map(shellQuote).join(" ");
  return handled(3, [
    `error: invalid retro policy in ${source} (${names})`,
    `action: fix the retro policy and run ${check}`,
  ]);
}

type LoadedLanding =
  | { error: CommandResult }
  | {
      policy: ReturnType<typeof policyAtCommit>;
      rules: ReadonlyMap<string, RetroLane>;
      land: string;
    };

function invalidLandingFields(
  policy: ReturnType<typeof policyAtCommit>,
  rules: ReadonlyMap<string, RetroLane> | undefined,
  land: string | undefined,
): Set<string> {
  const hasLanes = policy.fields.has("Retro lanes");
  const invalid = new Set<string>();
  for (const key of ["Retro lanes", "Retro land"]) {
    if (policy.invalidFields.has(key) && (key !== "Retro land" || hasLanes)) invalid.add(key);
  }
  if (hasLanes && policy.invalidFields.has("High risk")) invalid.add("High risk");
  if (policy.fields.has("Retro lanes") && rules === undefined) invalid.add("Retro lanes");
  if (hasLanes && policy.fields.has("Retro land") && land === undefined) invalid.add("Retro land");
  const rawRisk = policy.fields.get("High risk");
  if (hasLanes && rawRisk !== undefined && !isValidHighRiskField(rawRisk)) invalid.add("High risk");
  return invalid;
}

function loadLandingPolicy(
  git: Git,
  root: string,
  base: string,
  orch: readonly string[],
): LoadedLanding {
  let policy: ReturnType<typeof policyAtCommit>;
  try {
    policy = policyAtCommit(root, base, git);
  } catch (err) {
    if (err instanceof PyValueError) return { error: holdVerify(err.message) };
    throw err;
  }
  const rawLanes = policy.fields.get("Retro lanes");
  const rawLand = policy.fields.get("Retro land");
  const rules = rawLanes === undefined ? undefined : parseRetroLanes(rawLanes);
  const land = rawLand === undefined ? undefined : parseRetroLand(rawLand);
  const invalid = invalidLandingFields(policy, rules, land);
  const readError = policy.errors.some((err) => err.startsWith("cannot read "));
  if (invalid.size > 0 || readError)
    return {
      error: invalidPolicy(policy.source ?? ".agents/orchestration.md", [...invalid], root, orch),
    };
  if (rules === undefined || land === undefined) return { error: handled(3, [LANDING_NO_POLICY]) };
  return { policy, rules, land };
}

function renderLanding(
  lane: RetroLane,
  land: string,
  base: string,
  head: string,
  repoDir: string | undefined,
  orch: readonly string[],
): CommandResult {
  const owner =
    lane === "owner-decision" ? "obtain the owner's decision on this exact range; " : "";
  const review =
    lane === "reviewed-pr" ? "obtain a clean cross-family review on this exact range; " : "";
  const hold = owner !== "" ? "hold landing; " : "";
  const verify = retroVerification(land, base, head, repoDir, orch);
  return handled(owner !== "" ? 3 : 0, [
    `action: ${hold}lane ${lane} for ${base}..${head}; ${owner}${review}${verify}`,
  ]);
}

function evaluateLane(
  git: Git,
  root: string,
  base: string,
  head: string,
  assetsPath: string,
  requested: RetroLane,
  repoDir: string | undefined,
  orch: readonly string[],
): CommandResult {
  const loaded = loadLandingPolicy(git, root, base, orch);
  if ("error" in loaded) return loaded.error;
  const fork = landingMergeBase(git, base, head);
  if (fork === undefined) return holdVerify(LANDING_NO_MERGE_BASE);
  let changes: ReturnType<typeof changedPaths>;
  try {
    changes = changedPaths(git, fork, head);
  } catch (err) {
    if (err instanceof UndecodablePath)
      return handled(3, [
        "action: hold landing; ask the owner to review the diff with non-UTF-8 paths",
      ]);
    if (err instanceof UnclassifiedDiff) return holdVerify(LANDING_BAD_DIFF);
    throw err;
  }
  if (changes.some((entry) => !pyPrintable(entry.path)))
    return holdVerify("ask the owner to review the diff with non-printable paths");
  const fallback = loaded.rules.has("default")
    ? (loaded.rules.get("default") as RetroLane)
    : retroDefaultLane(assetsPath);
  if (fallback === undefined) return holdVerify("invalid preferences.retro.default_lane in assets");
  const risk = retroRiskMatcher(loaded.policy.fields);
  const lane = maxLane(requested, classifyLandingChanges(loaded.rules, fallback, risk, changes));
  return renderLanding(lane, loaded.land, base, head, repoDir, orch);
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
  requirePlainAssets(assetsPath, repo, true);
  const rawRoot = flagText(flags, "--repo-dir");
  const root = resolveRepoDir(rawRoot, env);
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
  const requested = (flagText(flags, "--landing-lane") ?? "reviewed-pr") as RetroLane;
  return evaluateLane(git, root, base, head, assetsPath, requested, rawRoot, orchWords(env));
}
