// `orch_policy_version.diagnostics`: the unknown-key warnings and the Skill-version hold of a policy.
import type { Policy } from "../../core/entry.ts";
import { compatibilityWarnings } from "../selection/policy-version.ts";
import { type Env, wrapDefer } from "./node-round-helpers.ts";
import { PROCESS_MAPS, repairMinimum, selectedPolicy, typed, version } from "./round-policy.ts";

type Diagnostics = { readonly warnings: readonly string[]; readonly hold: string | null };

/** `minimum_version(fields["Skill-version"])`. */
export function declaredMinimum(policy: Policy): readonly string[] | undefined {
  const raw = policy.fields.get("Skill-version");
  return raw?.startsWith(">=") === true ? version(raw.slice(2)) : undefined;
}

export function policyDiagnostics(
  dir: string,
  policy: Policy,
  unknown: string[][],
  env: Env,
): Diagnostics {
  const lines = wrapDefer(() => compatibilityWarnings(dir, policy, unknown, env.HOME)).map((line) =>
    line.slice("warning: ".length),
  );
  const invalid =
    policy.invalidFields.has("Skill-version") ||
    (policy.fields.has("Skill-version") && declaredMinimum(policy) === undefined);
  return {
    warnings: lines.slice(0, unknown.length),
    hold: invalid ? repairMinimum(policy) : (lines[unknown.length] ?? null),
  };
}

/** `report_compatibility(root, gate=True)`: the warnings it prints and the hold it returns. */
export function checkoutDiagnostics(root: string, env: Env): Diagnostics {
  const [dir, policy] = selectedPolicy(root, false, { ...env });
  if (!policy.found) return { warnings: [], hold: null };
  const unknown: string[][] = [];
  for (const [key, raw] of Array.from(policy.fields)) {
    const paths: string[][] = [];
    if (Object.hasOwn(PROCESS_MAPS, key)) typed(key, raw, paths);
    unknown.push(...paths);
  }
  return policyDiagnostics(dir, policy, unknown, env);
}
