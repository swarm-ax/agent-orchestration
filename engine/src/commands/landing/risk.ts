// `_landing_high_risk` (orch_landing_policy.py): whether the range the landing merges touches a High risk
// rule of the target policy. The matcher and the diff reader are the review ones (`review/risk-paths.ts`).
import { shown } from "../../supervision/text.ts";
import { isMap, truthy } from "../review/projection.ts";
import { reviewCommit, type Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import {
  changedPaths,
  classifyHighRisk,
  riskPathMatcher,
  UnclassifiedDiff,
  UndecodablePath,
  type HighRiskInput,
  type HighRiskRule,
} from "../review/risk-paths.ts";
import { landCheckCommand, named, optStr, type LandArgs } from "./command.ts";
import type { Json, JsonObject, Target } from "./ports.ts";
import { LandingError } from "./stop.ts";

const KINDS: readonly string[] = ["glob", "source", "class"];
const isKind = (kind: unknown): kind is HighRiskRule["kind"] =>
  typeof kind === "string" && KINDS.includes(kind);

/** A parsed rule is exactly `{kind, value}`: `auto_activating` compares whole dicts. */
function rule(entry: Json): HighRiskRule {
  if (!isMap(entry) || Object.keys(entry).length !== 2)
    throw new LandingError("repair the malformed High risk rule in the target policy");
  const kind = entry["kind"];
  const value = entry["value"];
  if (!isKind(kind) || typeof value !== "string")
    throw new LandingError("repair the malformed High risk rule in the target policy");
  return { kind, value };
}

function strings(value: unknown, name: string): readonly string[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
  throw new LandingError(`repair ${name} in the target policy`);
}

function highRiskRules(policy: JsonObject): readonly HighRiskRule[] {
  const raw = policy["High risk"];
  if (raw !== undefined && !Array.isArray(raw))
    throw new LandingError("repair High risk in the target policy");
  return ((raw ?? []) as readonly Json[]).map(rule);
}

/** The `auto_activating_exclude` globs; `risk_path_matcher` reads them only for an auto-activating rule. */
function exclusions(policy: JsonObject, rules: readonly HighRiskRule[]): readonly string[] {
  const auto = rules.some((entry) => entry.kind === "class" && entry.value === "auto-activating");
  const options = policy["Review-options"];
  if (!auto || !truthy(options)) return [];
  if (!isMap(options)) throw new LandingError("repair Review-options in the target policy");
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

/**
 * `orch_gate_target.promote`: raise `a.risk` when a known target tip's High risk rules match the
 * reviewed diff or cannot classify it. An invalid target policy or range error is discarded and never promotes.
 */
export function promoteTarget(
  a: Record<string, unknown>,
  target: Target | null,
  git: Git,
  base: string | null,
  head: string | null,
  emit: (line: string) => void,
): boolean {
  if (
    !truthy(base) ||
    !truthy(head) ||
    target === null ||
    !truthy(target.tip) ||
    target.error !== "" ||
    target.rangeError !== ""
  )
    return false;
  try {
    const rules = highRiskRules(target.policy);
    if (riskPathMatcher({ rules }) === undefined) return false;
    const input: HighRiskInput = {
      rules,
      autoActivatingExclude: exclusions(target.policy, rules),
    };
    if (classifyHighRisk(input, changedPaths(git, base as string, head as string)).risk !== "high")
      return false;
    if (optStr(a, "risk") !== "high") emit("risk promoted to high by target High risk rules");
  } catch (error) {
    if (error instanceof Defer) throw error;
    const detail =
      error instanceof UndecodablePath || error instanceof UnclassifiedDiff
        ? error.message
        : error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error);
    emit(
      `warning: cannot classify the reviewed diff with target High risk rules (${shown(detail, 120)}); treating risk as high`,
    );
  }
  a["risk"] = "high";
  return true;
}
