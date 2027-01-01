// The holds `dispatch_check_cmd` answers before it reads a receipt or an observation.
import { dirname } from "node:path";

import { readPolicy } from "../commands/selection/io.ts";
import { dispatchPolicyField } from "../commands/selection/policy-fields.ts";
import type { FieldCheck } from "../core/entry.ts";
import { policyHold } from "./harness-scope.ts";
import { heldPause } from "./held-plan.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import { receiptAssets } from "./receipt-lookup.ts";
import { literalPath } from "./receipt-parse.ts";
import {
  action,
  type DispatchEnv,
  type DispatchResult,
  flagValue,
  handled,
  type readArgs,
} from "./result.ts";

/** Python prints a warning above the hold for a policy it only partly reads. */
function quietPolicy(root: string): boolean {
  const check: FieldCheck = (key, value) =>
    key === "Skill-version" ? [] : dispatchPolicyField(key, value, root).errors;
  return readPolicy(root, check, false).errors.length === 0;
}

/** Python holds on the checkout's policy first, then on a paused plan. */
export function entryHold(
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
): DispatchResult | undefined {
  return policyHold(args, env) ?? pausedHold(args, env);
}

/**
 * A paused plan holds the ref: it exits 0 and records nothing. `undefined` leaves the call to the
 * checks that follow, which defer on any doubt.
 */
function pausedHold(
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
): DispatchResult | undefined {
  const ref = flagValue(args, "--ref") ?? "";
  if (ref === "" || !isAscii(ref) || !isPrintable(ref) || pyStrip(ref) !== ref) return undefined;
  // `--repo-dir` moves the policy Python reads; `--repo-name` scopes a bare number.
  if (args.flags.has("--repo-dir") || (ref.startsWith("#") && args.flags.has("--repo-name")))
    return undefined;
  // `--assets` is already literal here; Python reads the variable's `~` literally too.
  if (env.assetsPath.startsWith("~")) return undefined;
  try {
    const assets = literalPath(env.cwd, env.assetsPath, env.env?.HOME);
    receiptAssets(env, assets, flagValue(args, "--harness"));
    if (!quietPolicy(env.repoRoot)) return undefined;
    const hold = heldPause(`${dirname(assets)}/plans`, ref);
    return hold === undefined ? undefined : handled(0, [action(hold)]);
  } catch {
    // Not modelled.
    return undefined;
  }
}
