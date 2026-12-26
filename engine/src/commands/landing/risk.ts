// `_landing_high_risk` (orch_landing_policy.py): whether the range the landing merges touches a High risk
// rule of the target policy. The matcher and the diff reader are the review ones (`review/risk-paths.ts`).
import { isMap, truthy } from "../review/projection.ts";
import { reviewCommit } from "../review/refs.ts";
import type { Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import {
  changedPaths,
  classifyHighRisk,
  riskPathMatcher,
  UnclassifiedDiff,
  UndecodablePath,
} from "../review/risk-paths.ts";
import type { HighRiskInput, HighRiskRule } from "../review/risk-paths.ts";
import { landCheckCommand, named, optStr } from "./command.ts";
import type { LandArgs } from "./command.ts";
import type { Json, JsonObject } from "./ports.ts";
import { LandingError } from "./stop.ts";

const KINDS: readonly string[] = ["glob", "source", "class"];
const isKind = (kind: unknown): kind is HighRiskRule["kind"] =>
  typeof kind === "string" && KINDS.includes(kind);

/** A parsed rule is exactly `{kind, value}`: `auto_activating` compares whole dicts. */
function rule(entry: Json): HighRiskRule {
  if (!isMap(entry) || Object.keys(entry).length !== 2) throw new Defer("High risk rule");
  const kind = entry["kind"];
  const value = entry["value"];
  if (!isKind(kind) || typeof value !== "string") throw new Defer("High risk rule");
  return { kind, value };
}

function strings(value: unknown, name: string): readonly string[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
  throw new Defer(`invalid ${name}`);
}

function highRiskRules(policy: JsonObject): readonly HighRiskRule[] {
  const raw = policy["High risk"];
  if (raw !== undefined && !Array.isArray(raw)) throw new Defer("invalid High risk");
  return ((raw ?? []) as readonly Json[]).map(rule);
}

/** The `auto_activating_exclude` globs; `risk_path_matcher` reads them only for an auto-activating rule. */
function exclusions(policy: JsonObject, rules: readonly HighRiskRule[]): readonly string[] {
  const auto = rules.some((entry) => entry.kind === "class" && entry.value === "auto-activating");
  const options = policy["Review-options"];
  if (!auto || !truthy(options)) return [];
  if (!isMap(options)) throw new Defer("invalid Review-options");
  return strings(options["auto_activating_exclude"], "auto_activating_exclude");
}

/** `_landing_high_risk(a, repo_dir, policy)`; `git` reads the checkout. Throws `LandingError`. */
export function landingHighRisk(a: LandArgs, git: Git, policy: JsonObject): boolean {
  if (a["risk"] === "high") return true;
  const rules = highRiskRules(policy);
  if (riskPathMatcher({ rules }) === undefined) return false;
  const input: HighRiskInput = { rules, autoActivatingExclude: exclusions(policy, rules) };
  const base = reviewCommit(git, optStr(a, "base"));
  const head = reviewCommit(git, named(a, "head") ? optStr(a, "head") : "HEAD");
  if (base === undefined || head === undefined)
    throw new LandingError("pass the current --base and --head to classify changed paths");
  try {
    return classifyHighRisk(input, changedPaths(git, base, head)).risk === "high";
  } catch (error) {
    if (error instanceof UndecodablePath) {
      const retry = landCheckCommand(a, ["--risk", "high"], ["risk"]);
      throw new LandingError(
        "a changed path is not valid UTF-8, so High risk rules cannot classify the diff; " +
          `land it as high risk: run ${retry}`,
      );
    }
    if (error instanceof UnclassifiedDiff)
      throw new LandingError("restore access to the committed diff and rerun the command");
    throw error;
  }
}
