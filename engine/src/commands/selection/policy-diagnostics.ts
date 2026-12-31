import type { Policy } from "../../core/entry.ts";
import type { Catalog } from "../../reviewer-selection/entry.ts";
import { catalogFamilies, models } from "./models-field.ts";
import { linkErrors } from "./policy-check.ts";
import { policyFailures } from "./policy-failures.ts";
import { MAPS, PLAIN, splitItems, type Field } from "./policy-fields.ts";
import { globDiagnostics, policyRisk, type GlobReport } from "./policy-risk.ts";
import { typedField } from "./policy-typed.ts";
import { dropUnknown, skillVersionField, type UnknownKeys } from "./policy-version.ts";

export { automaticRiskGlobs, globDiagnostics, globLines, policyRisk } from "./policy-risk.ts";
export { policyFlags, pyInteger, type Flags } from "./policy-argv.ts";
export { policyRepo } from "./policy-repo.ts";
export { activationNotice } from "./policy-check.ts";
export { settledText } from "./policy-options.ts";
export { compatibilityWarnings } from "./policy-version.ts";
export type { Field, GlobReport };

/** The unknown keys, invalid options and Review-options a reader of no other field needs. */
export function contextPolicyFields(
  policy: Policy,
  dir: string,
): { unknown: UnknownKeys; review: Record<string, unknown> } {
  const unknown: UnknownKeys = [];
  let review = {};
  for (const [key, value] of Array.from(policy.fields)) {
    if (key !== "Skill-version" && !MAPS.has(key)) continue;
    const field =
      key === "Skill-version"
        ? skillVersionField(policy)
        : typedField(key, value, dir, (name, map) => dropUnknown(name, map, unknown));
    if (field.errors.length > 0) policy.invalidFields.add(field.invalidOption ?? key);
    if (key === "Review-options") review = field.values ?? {};
  }
  return { unknown, review };
}

/** `automatic`: `High risk` names the automatic landing class. */
export function typedPolicy(
  dir: string,
  policy: Policy,
  catalog: Catalog,
  checkLinks: boolean,
): { fields: Map<string, Field>; automatic: boolean; globs: GlobReport; unknown: UnknownKeys } {
  const unknown: UnknownKeys = [];
  const fields = new Map<string, Field>();
  const source = policy.source ?? "AGENTS.md";
  const lanes = policy.fields.has("Retro lanes");
  let automatic = false;
  for (const [key, value] of Array.from(policy.fields)) {
    const checkNote = (note: string) => (checkLinks ? linkErrors(key, note, dir, source) : []);
    let field: Field;
    if (key === "High risk") {
      const risk = policyRisk(value, dir, source, lanes);
      automatic = risk.automatic;
      policy.warnings.push(...risk.warnings);
      field = risk;
    } else if (key === "Models")
      field = models(splitItems(value), { families: catalogFamilies(catalog), checkNote });
    else if (key === "Known failures") field = policyFailures(value);
    else if (key === "Skill-version") field = skillVersionField(policy);
    else if (PLAIN.includes(key) || (key === "Retro land" && !lanes))
      field = { errors: checkNote(value) };
    else field = typedField(key, value, dir, (name, map) => dropUnknown(name, map, unknown));
    fields.set(key, field);
    policy.errors.push(...field.errors);
    if (field.invalidOption !== undefined) policy.invalidFields.add(field.invalidOption);
    if (field.errors.length > 0 && key !== "Models" && key !== "Known failures")
      policy.invalidFields.add(key);
  }
  policy.typed = true;
  return { fields, automatic, globs: globDiagnostics(policy.fields, source), unknown };
}
