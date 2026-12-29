// The harness overlay and the repository hold `dispatch-check` applies before it reads anything.
import { compatibility } from "../commands/review/round-policy.ts";
import { readPolicy } from "../commands/selection/io.ts";
import { dispatchPolicyField } from "../commands/selection/policy-fields.ts";
import type { FieldCheck, YamlMap } from "../core/entry.ts";
import { HARNESS_ID } from "../host/text.ts";
import { openThread } from "../host/thread.ts";
import { isAscii } from "./pycompat.ts";
import { checkSkillVersion } from "./receipt-parse.ts";
import {
  action,
  deferNow,
  effectiveAssets,
  type DispatchEnv,
  type DispatchResult,
  flagValue,
  handled,
  type readArgs,
} from "./result.ts";
import { finalCheckout } from "./verdict-range.ts";

/**
 * Overlay preferences whose merge into the shared ones is all Python does with them. It reads
 * `ledger` from the unscoped file and keeps `review` and `plans` elsewhere too.
 */
const MERGED: readonly string[] = [
  "below_tier",
  "dispatch",
  "exhausted_threshold",
  "implementer_family",
  "low_threshold",
  "new_conversations",
  "orchestrator",
  "pay_per_use",
  "selection",
  "ui_fallback",
  "usage",
];

const merged = (preferences: YamlMap): boolean =>
  [...preferences.keys()].every((key) => MERGED.includes(key));

/** `--harness`, else the harness the caller's environment names. */
function currentHarness(named: string | undefined, env: DispatchEnv): string | undefined {
  if (named === undefined) {
    const vars = env.env ?? deferNow("no environment");
    return openThread({ env: vars, cwd: env.cwd, assetsPath: env.assetsPath }).harness;
  }
  if (!HARNESS_ID.test(named)) deferNow("the harness name needs Python");
  return named;
}

/** The assets as this harness sees them, for the overlays whose whole effect the engine has. */
export function harnessAssets(raw: YamlMap, named: string | undefined, env: DispatchEnv): YamlMap {
  if (!raw.has("harnesses")) return raw;
  const scopes = raw.get("harnesses");
  if (!(scopes instanceof Map)) return deferNow("harness overlays");
  const harness = currentHarness(named, env);
  if (harness !== undefined && scopes.has(harness)) {
    const own = scopes.get(harness);
    if (!(own instanceof Map)) return deferNow("harness overlays");
    const preferences = own.get("preferences");
    if (preferences !== undefined && !(preferences instanceof Map && merged(preferences)))
      deferNow("harness preferences need Python");
  }
  const view = effectiveAssets(raw, harness);
  // The adapter would parse the observation as one harness and name aliases as another.
  const adapter = view.adapters.get("dispatch");
  if (adapter !== undefined && adapter !== harness) deferNow("harness dispatch adapter");
  return view.assets;
}

/** `report_compatibility(root, gate=True)`: Python holds on the checkout before any other check. */
export function policyHold(
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
): DispatchResult | undefined {
  const { repoRoot } =
    flagValue(args, "--repo-dir") === undefined ? env : finalCheckout(args, env, true);
  const hold = compatibility(repoRoot, { ...env.env });
  if (hold === undefined) return undefined;
  // Git settings or an unusual root may give Python another checkout, so another policy.
  if (Object.keys(env.env ?? {}).some((name) => name.startsWith("GIT_")) || !isAscii(repoRoot))
    deferNow("repository policy needs Python");
  return handled(3, [action(`hold dispatch; ${hold}`)]);
}

/** Defers on a policy this receipt path cannot read or whose version it cannot meet. */
export function requireQuietPolicy(root: string): void {
  const check: FieldCheck = (key, value) => dispatchPolicyField(key, value, root).errors;
  const policy = readPolicy(root, check, false);
  checkSkillVersion(policy.fields.get("Skill-version"));
  if (
    policy.invalidFields.has("Skill-version") ||
    policy.errors.some((error) => error.startsWith("cannot read "))
  )
    deferNow("repository policy needs Python");
}
