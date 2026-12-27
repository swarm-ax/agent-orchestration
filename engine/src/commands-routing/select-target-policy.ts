import type { Json, TipPolicy } from "../commands/landing/ports.ts";
import { policyAtCommit } from "../commands/review/policy-at-commit.ts";
import type { Git } from "../commands/review/refs.ts";
import { REVIEW_OPTION_CHECKS } from "../commands/review/round-options.ts";
import { policyCompatibility, typed } from "../commands/review/round-policy.ts";
import { highRiskItems, parseField } from "../commands/selection/policy-fields.ts";
import { deferNow } from "./types.ts";

/** Validate the committed fields before projecting the subset select reads. */
export function targetPolicy(root: string, tip: string, git: Git): TipPolicy {
  const policy = policyAtCommit(root, tip, git);
  if (policy.errors.length || policyCompatibility(policy) !== undefined)
    deferNow("invalid target policy");
  const parsed: Record<string, Json> = {};
  for (const [key, raw] of Array.from(policy.fields)) {
    if (key === "Skill-version") continue;
    if (key === "Review-options") {
      const result = typed(key, raw);
      if (
        !result ||
        result[1] ||
        [...result[0]].some(([name, value]) => REVIEW_OPTION_CHECKS[name]?.(value) !== true)
      )
        deferNow("Review-options");
      parsed[key] = JSON.parse(raw) as Json;
      continue;
    }
    if (key === "High risk") {
      // Never validate a committed source path against the working tree.
      if (raw.includes("source:")) deferNow("unsupported target field");
      const rules: Json[] = [];
      for (const [kind, value] of highRiskItems(raw, root)) rules.push({ kind, value });
      parsed[key] = rules;
    } else if (parseField(key, raw, root).errors.length) deferNow("unsupported target field");
  }
  return {
    errors: [],
    invalidFields: [],
    sourceRel: policy.source ?? null,
    fields: Object.fromEntries(policy.fields),
    parsed,
    warnings: [],
    skillHold: null,
  };
}
