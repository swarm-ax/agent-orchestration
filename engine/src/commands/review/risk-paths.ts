// High risk path rules, matching skills/agent-orchestration/scripts/orch_risk_paths.py: explicit
// globs and source paths, plus the opt-in `class:auto-activating` globs minus the
// Review-options `auto_activating_exclude` globs. A gitlink (submodule) path stands for its subtree.
import { isUtf8 } from "node:buffer";

import type { GitResult } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { anyMatch, globMatch, globRegExp, hasGlobMagic } from "./glob.ts";
import { isSafeRef } from "./refs.ts";
import type { Git } from "./refs.ts";

export const POLICY_PATH = ".agents/orchestration.md";
export const AUTO_GLOBS: readonly string[] = (
  `${POLICY_PATH} .github/actions/** .github/CODEOWNERS .github/workflows/** .gitea/workflows/** ` +
  ".forgejo/workflows/** .gitlab-ci.yml .circleci/** azure-pipelines.yml bitbucket-pipelines.yml " +
  ".buildkite/** .travis.yml Jenkinsfile .claude/settings*.json .claude/hooks/** .codex/** .pi/** " +
  ".cursor/hooks.json .gemini/settings.json .husky/** .githooks/** .pre-commit-config.yaml " +
  "hooks/** release/** lefthook*.yml lefthook*.yaml .lefthook*.yml .lefthook*.yaml"
).split(" ");
const DIFF = "diff --raw --no-renames --no-ext-diff --no-textconv --ignore-submodules=none -z";
const DOCS = pythonRegex(
  String.raw`(?:^|/)(?:docs?|tests?|__tests__|fixtures)(?:/|$)|\.(?:md|rst|txt)$`,
  "i",
);
const AGENT_TEST = pythonRegex(String.raw`(?:^|/)(?:test_|[^/]+[.-](?:spec|test)\.)`, "i");
// Python `"160000" in metadata.removeprefix(":").split()[:2]`: either mode is a gitlink.
const GITLINK = pythonRegex(String.raw`\A:?\s*(?:\S+\s+)?160000(?:\s|\Z)`);
const withoutDot = (value: string) => (value.startsWith("./") ? value.slice(2) : value);
const compile = (globs: readonly string[]) => globs.map((glob) => globRegExp(glob));

/** Git cannot list the committed diff's paths, so High risk rules cannot classify it. */
export class UnclassifiedDiff extends Error {
  override name = "UnclassifiedDiff";
}
export class UndecodablePath extends UnclassifiedDiff {
  override name = "UndecodablePath";
}
export type HighRiskRule = { kind: "glob" | "source" | "class"; value: string };
export interface HighRiskInput {
  rules: readonly HighRiskRule[];
  /** The validated Review-options `auto_activating_exclude` globs. */
  autoActivatingExclude?: readonly string[] | undefined;
}
export type ChangedPath = { path: string; gitlink: boolean };
type Change = string | ChangedPath;
/** `unchanged`: no rule matched, so the declared risk stands. */
export type HighRiskResult = { risk: "high" | "unchanged"; matchedPaths: string[] };
export type RiskMatcher = (path: string, subtree?: boolean) => boolean;

// Rules from a raw `High risk` value, as orch_review_carb._normalize_policy_for_matcher reads them;
// validating the field (_parse_high_risk_field) belongs to the typed policy checks.
export function highRiskRules(value: string): HighRiskRule[] {
  const rule = (entry: string): HighRiskRule => {
    for (const kind of ["class", "source"] as const)
      if (entry.startsWith(`${kind}:`)) return { kind, value: strip(entry.slice(kind.length + 1)) };
    return { kind: "glob", value: entry };
  };
  const entries = value.split(";").map(strip);
  return entries.filter((entry) => entry !== "").map(rule);
}

/** Whether `class:auto-activating` covers this path: docs, tests and agent-local tests do not. */
export function autoPath(path: string): boolean {
  if (path === POLICY_PATH) return true;
  if (DOCS.test(path)) return false;
  const agentLocal = path.startsWith(".codex/") || path.startsWith(".pi/");
  if (agentLocal && !path.includes("/hooks/")) return !AGENT_TEST.test(path);
  return true;
}

/** A gitlink records a whole subtree: match when a rule can reach it or any ancestor of a match. */
export function gitlinkIsHighRisk(
  path: string,
  globs: readonly string[],
  sources: ReadonlySet<string>,
): boolean {
  if ([...sources].some((source) => source.startsWith(`${path}/`))) return true;
  return globs.some((glob) => {
    if (globMatch(glob, `${path}/`)) return true;
    const parts = glob.split("/");
    for (let index = 1; index < parts.length; index++)
      if (globMatch(parts.slice(0, index).join("/"), path, false)) return true;
    const cut = glob.indexOf("**");
    return cut >= 0 && globMatch(`${glob.slice(0, cut)}**`, `${path}/`);
  });
}

/** The compiled rules, or undefined when no rule can match a path. */
export function riskPathMatcher(input: HighRiskInput): RiskMatcher | undefined {
  const values = (kind: HighRiskRule["kind"]) =>
    input.rules.filter((rule) => rule.kind === kind).map((rule) => withoutDot(rule.value));
  const globs = values("glob");
  const sources = new Set(values("source"));
  const isAuto = (rule: HighRiskRule) => rule.kind === "class" && rule.value === "auto-activating";
  const auto = input.rules.some(isAuto) ? AUTO_GLOBS : [];
  if (globs.length === 0 && sources.size === 0 && auto.length === 0) return undefined;
  const patterns = compile(globs);
  const automatic = compile(auto);
  const excluded = auto.length > 0 ? (input.autoActivatingExclude ?? []) : [];
  const exclusions = compile(excluded);
  const wholeTree = (glob: string) =>
    glob.endsWith("/") || glob.endsWith("/**") || !hasGlobMagic(glob);
  const subtreeExclusions = compile(excluded.filter(wholeTree));
  return (path, subtree = false) => {
    if (sources.has(path) || anyMatch(patterns, path)) return true;
    if (subtree && gitlinkIsHighRisk(path, globs, sources)) return true;
    if (automatic.length === 0 || !autoPath(path)) return false;
    if (anyMatch(subtree ? subtreeExclusions : exclusions, subtree ? `${path}/` : path))
      return false;
    return anyMatch(automatic, path) || (subtree && gitlinkIsHighRisk(path, auto, new Set()));
  };
}

/** Risk for a changed-path list; a plain string is a regular file, not a gitlink. */
export function classifyHighRisk(input: HighRiskInput, paths: readonly Change[]): HighRiskResult {
  const matcher = riskPathMatcher(input) ?? (() => false);
  const matchedPaths = paths
    .map((change) => (typeof change === "string" ? { path: change, gitlink: false } : change))
    .filter((change) => matcher(change.path, change.gitlink))
    .map((change) => change.path);
  return { risk: matchedPaths.length > 0 ? "high" : "unchanged", matchedPaths };
}

/** `git diff --raw -z` records; mode 160000 on either side marks a gitlink. */
export function parseRawDiff(text: string): ChangedPath[] {
  const parts = text.split("\0").slice(0, -1);
  if (parts.length % 2 !== 0) throw new UnclassifiedDiff("git returned an incomplete diff");
  const changes: ChangedPath[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    const gitlink = GITLINK.test(parts[index] ?? "");
    changes.push({ path: parts[index + 1] ?? "", gitlink });
  }
  return changes;
}

/** Stdout as Python text mode reads it: strict UTF-8 (else UndecodablePath), universal newlines. */
export function utf8Stdout(result: GitResult): string {
  if (!isUtf8(result.stdoutBytes)) throw new UndecodablePath("a changed path is not valid UTF-8");
  return result.stdout;
}

/** Paths changed from base to head; throws UnclassifiedDiff, and unsafe refs never reach git. */
export function changedPaths(git: Git, base: string, head: string): ChangedPath[] {
  if (!isSafeRef(base) || !isSafeRef(head)) throw new UnclassifiedDiff("invalid base or head ref");
  const result = git([...DIFF.split(" "), base, head, "--"]);
  const text = utf8Stdout(result);
  if (result.code !== 0) throw new UnclassifiedDiff("git cannot read the committed diff");
  return parseRawDiff(text);
}
