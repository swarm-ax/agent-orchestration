import { preference, type Policy, type YamlMap } from "../../core/entry.ts";
import { bundledFamilies, models } from "./models-field.ts";
import { linkErrors } from "./policy-check.ts";
import { policyFailures } from "./policy-failures.ts";
import { parseField, PLAIN, splitItems, type Field } from "./policy-fields.ts";
import { policyRisk, type RiskField } from "./policy-risk.ts";
import { deferNow } from "./types.ts";

export { automaticRiskGlobs } from "./policy-risk.ts";
export type { Field, RiskField };

export function contextPolicyFields(policy: Policy, dir: string): void {
  for (const [key, value] of Array.from(policy.fields))
    if (parseField(key, value, dir).errors.length > 0) policy.invalidFields.add(key);
}

export function typedPolicy(
  dir: string,
  policy: Policy,
  assetsPath: string,
  checkLinks: boolean,
): { fields: Map<string, Field>; risk: RiskField | undefined } {
  const fields = new Map<string, Field>();
  const source = policy.source ?? "AGENTS.md";
  const lanes = policy.fields.has("Retro lanes");
  let risk: RiskField | undefined;
  for (const [key, value] of Array.from(policy.fields)) {
    const checkNote = (note: string) => (checkLinks ? linkErrors(key, note, dir, source) : []);
    let field: Field;
    if (key === "High risk") {
      risk = policyRisk(value, dir, source, lanes);
      policy.warnings.push(...risk.warnings);
      field = risk;
    } else if (key === "Models")
      field = models(splitItems(value), { families: bundledFamilies(assetsPath), checkNote });
    else if (key === "Known failures") field = policyFailures(value);
    else if (PLAIN.includes(key) || (key === "Retro land" && !lanes))
      field = { errors: checkNote(value) };
    else field = parseField(key, value, dir);
    fields.set(key, field);
    policy.errors.push(...field.errors);
    if (field.errors.length > 0 && key !== "Models" && key !== "Known failures")
      policy.invalidFields.add(key);
  }
  policy.typed = true;
  return { fields, risk };
}

export function activationNotice(assets: YamlMap): string[] {
  if (assets.has("harnesses")) deferNow("scoped automatic landing risk warning");
  const setting = preference(assets, "review.cross_family_high_risk");
  return setting === true || setting === "strict"
    ? []
    : [
        'warning: class:auto-activating needs review.cross_family_high_risk; set "cross_family_high_risk": true in Review-options',
      ];
}
