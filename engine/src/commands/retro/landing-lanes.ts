import { readFileSync } from "node:fs";

import { parseYaml, strip, type YamlValue } from "../../core/yaml.ts";
import { pyPrintable } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shellQuote } from "../../supervision/text.ts";
import { globRegExp, hasGlobMagic } from "../review/glob.ts";
import { isCommitSha, type Git } from "../review/refs.ts";
import {
  gitlinkIsHighRisk,
  highRiskRules,
  riskPathMatcher,
  type ChangedPath,
  type RiskMatcher,
} from "../review/risk-paths.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { shellWords } from "../shared/shell-words.ts";

export { pyPrintable } from "../../host/text.ts";
export { shellQuote } from "../../supervision/text.ts";
export { changedPaths, UnclassifiedDiff, UndecodablePath } from "../review/risk-paths.ts";

export type RetroLane = "direct" | "reviewed-pr" | "owner-decision";

const RETRO_LANES: readonly string[] = ["direct", "reviewed-pr", "owner-decision"];
const RETRO_DEFAULT_LANE: RetroLane = "reviewed-pr";

const OUTER_TICKS = pythonRegex("^`([^`]+)`\\Z");
const UNSAFE_LANE_GLOB = pythonRegex(String.raw`[\s,{}:\[\]]|\*\*\*|//|^[/~!]|(^|/)\.\.?(/|$)`);
const MD_LINK = pythonRegex(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);
const PREFIXED_RULE = pythonRegex(String.raw`^(source|class):`, "s");
const JSON_KEY = pythonRegex(String.raw`("(?:[^"\\]|\\.)*")(?=\s*:)`);

function isRetroLane(value: unknown): value is RetroLane {
  return typeof value === "string" && RETRO_LANES.includes(value);
}

function laneRank(lane: RetroLane): number {
  return RETRO_LANES.indexOf(lane);
}

export function maxLane(left: RetroLane, right: RetroLane): RetroLane {
  return laneRank(left) >= laneRank(right) ? left : right;
}

function hasDuplicateJsonKeys(raw: string): boolean {
  const keys = raw.split(JSON_KEY).filter((_, idx) => idx % 2 === 1);
  try {
    return new Set(keys.map((key) => String(JSON.parse(key)))).size !== keys.length;
  } catch {
    return false;
  }
}

function isSafeLaneGlob(glob: string): boolean {
  if (glob === "" || glob.includes("\\") || !pyPrintable(glob)) return false;
  if (PREFIXED_RULE.test(glob) || UNSAFE_LANE_GLOB.test(glob) || MD_LINK.test(glob)) return false;
  try {
    globRegExp(glob.startsWith("./") ? glob.slice(2) : glob);
    return true;
  } catch {
    return false;
  }
}

/** Port of `orch_policy_schema.parse_retro_policy` for `Retro lanes`. */
export function parseRetroLanes(raw: string): ReadonlyMap<string, RetroLane> | undefined {
  if (hasDuplicateJsonKeys(raw)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const rules = new Map<string, RetroLane>();
  for (const [glob, lane] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isRetroLane(lane)) return undefined;
    if (glob !== "default" && !isSafeLaneGlob(glob)) return undefined;
    rules.set(glob, lane);
  }
  return rules;
}

/** Port of `orch_policy_schema.parse_retro_policy` for `Retro land`. */
export function parseRetroLand(raw: string): string | undefined {
  const inner = OUTER_TICKS.exec(raw)?.[1];
  const command = inner === undefined ? raw : strip(inner);
  if (command === "" || command.includes("`") || !pyPrintable(command)) return undefined;
  const argv = shellWords(command);
  return Array.isArray(argv) && (argv[0] ?? "") !== "" ? command : undefined;
}

function yamlObjectField(map: YamlValue | undefined, key: string): YamlValue | undefined {
  return map instanceof Map ? map.get(key) : undefined;
}

/** Reads `preferences.retro.default_lane` from `assetsPath`, or `undefined` when invalid. */
export function retroDefaultLane(assetsPath: string): RetroLane | undefined {
  if (isAbsent(assetsPath)) return RETRO_DEFAULT_LANE;
  let parsed: YamlValue;
  try {
    parsed = parseYaml(readFileSync(assetsPath, "utf8"));
  } catch {
    return undefined;
  }
  const retro = yamlObjectField(yamlObjectField(parsed, "preferences"), "retro");
  if (retro === undefined) return RETRO_DEFAULT_LANE;
  if (!(retro instanceof Map)) return undefined;
  const raw = retro.get("default_lane");
  if (raw === undefined) return RETRO_DEFAULT_LANE;
  return isRetroLane(raw) ? raw : undefined;
}

/** Compiles `High risk` and `Review-options.auto_activating_exclude` from policy fields. */
export function retroRiskMatcher(fields: ReadonlyMap<string, string>): RiskMatcher | undefined {
  const rawRisk = fields.get("High risk");
  if (rawRisk === undefined) return undefined;
  let autoActivatingExclude: string[] | undefined;
  const rawOptions = fields.get("Review-options");
  if (rawOptions !== undefined) {
    try {
      const parsed = JSON.parse(rawOptions) as Record<string, unknown>;
      const list = parsed.auto_activating_exclude;
      if (Array.isArray(list) && list.every((item) => typeof item === "string"))
        autoActivatingExclude = list;
    } catch {
      autoActivatingExclude = undefined;
    }
  }
  return riskPathMatcher({ rules: highRiskRules(rawRisk), autoActivatingExclude });
}

type CompiledRule = { glob: string; pattern: RegExp; lane: RetroLane };

/** Port of `orch_retro_paths._retro_classify_paths`. */
function classifyRetroPaths(
  rules: ReadonlyMap<string, RetroLane>,
  fallbackLane: RetroLane,
  risk: RiskMatcher | undefined,
  paths: readonly string[],
  subtrees: ReadonlySet<string>,
): RetroLane {
  const defaultLane = rules.get("default") ?? fallbackLane;
  const patterns: CompiledRule[] = [];
  rules.forEach((lane, rawGlob) => {
    if (rawGlob === "default") return;
    const glob = rawGlob.startsWith("./") ? rawGlob.slice(2) : rawGlob;
    patterns.push({ glob, pattern: globRegExp(glob), lane });
  });
  const subtreePatterns = patterns.filter(
    ({ glob }) => glob.endsWith("/") || glob.endsWith("**") || !hasGlobMagic(glob),
  );
  let result = defaultLane;
  for (const path of paths) {
    const isSubtree = subtrees.has(path);
    const matches: RetroLane[] = [];
    for (const rule of patterns) {
      if (rule.pattern.test(path)) matches.push(rule.lane);
      else if (isSubtree && gitlinkIsHighRisk(path, [rule.glob], new Set()))
        matches.push(rule.lane);
    }
    if (isSubtree && !subtreePatterns.some((rule) => rule.pattern.test(`${path}/`)))
      matches.push(defaultLane);
    let lane = defaultLane;
    for (const match of matches) lane = maxLane(lane, match);
    if (risk !== undefined && risk(path, isSubtree)) lane = maxLane(lane, "reviewed-pr");
    result = maxLane(result, lane);
  }
  return result;
}

/** Classifies committed diff changes, including gitlink entry-level promotion. */
export function classifyLandingChanges(
  rules: ReadonlyMap<string, RetroLane>,
  fallbackLane: RetroLane,
  risk: RiskMatcher | undefined,
  changes: readonly ChangedPath[],
): RetroLane {
  const paths = changes.map((entry) => entry.path);
  const subtrees = new Set(changes.filter((entry) => entry.gitlink).map((entry) => entry.path));
  let final = classifyRetroPaths(rules, fallbackLane, risk, paths, subtrees);
  if (subtrees.size > 0) {
    const entryLane = classifyRetroPaths(rules, fallbackLane, risk, [...subtrees], new Set());
    final = maxLane(final, entryLane);
  }
  return final;
}

/** Port of `orch_landing_preflight._landing_merge_base`. */
export function landingMergeBase(git: Git, base: string, head: string): string | undefined {
  const res = git(["merge-base", "--all", base, head]);
  const out = res.stdout.trim();
  return res.code === 0 && isCommitSha(out) ? out : undefined;
}

/** Port of `orch_retro._retro_verification`. */
export function retroVerification(
  value: string,
  base: string,
  head: string,
  repoDir: string | undefined,
): string {
  if (value !== "required-checks") return `run \`${value}\` on this final revision before landing`;
  const args = ["--ref", "<ref>", "--risk", "<risk>", "--base", base, "--head", head];
  if (repoDir !== undefined) args.push("--repo", repoDir);
  const cmd = (parts: readonly string[]) => ["orch.py", ...parts].map(shellQuote).join(" ");
  const manual = cmd(["land-check", ...args]);
  const adapter = cmd([
    "land-check",
    ...args,
    "--adapter",
    "<adapter>",
    "--target",
    "<target>",
    "--operation",
    "merge",
  ]);
  const item = cmd(["item", "<plan>", "<id>", "--state", "<done-state>"]);
  return (
    `land with ${adapter}; the forge's required checks are the verifier; ` +
    `without an adapter, preflight with ${manual}, ` +
    "then merge through the forge's enforced required checks on that head; " +
    `if tracked in a plan, record the outcome with ${item}`
  );
}
