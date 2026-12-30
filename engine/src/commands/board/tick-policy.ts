import { statSync } from "node:fs";

import type { Policy } from "../../core/policy.ts";
import { shellQuote } from "../../supervision/text.ts";
import { typed } from "../review/round-policy.ts";
import { checkoutRoot, readPolicy } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { absPath, expandUser } from "../shared/paths.ts";
import { lexical, type Parsed } from "./args.ts";
import type { BoardEnv } from "./sandbox.ts";
import { nudgeZone } from "./tick-clock.ts";

export class TickPolicyReadError extends Error {
  constructor(root: string) {
    super(
      `hold; run ${["orch.py", "policy", "--check", "--repo-dir", root].map(shellQuote).join(" ")} and repair the policy`,
    );
  }
}

function policyAt(root: string): Policy {
  const policy = readPolicy(root, () => [], false);
  if (policy.errors.some((message) => message.startsWith("cannot read ")))
    throw new TickPolicyReadError(root);
  if (policy.errors.length > 0) deferNow("repository policy has errors");
  return policy;
}

export function tickPolicy(env: BoardEnv, parsed: Parsed): Policy {
  const root = checkoutRoot(env.cwd, env.env);
  const flag = parsed.flags.get("--repo");
  if (typeof flag !== "string") return policyAt(root);
  const path = expandUser(flag, env.env?.HOME ?? env.home);
  if (path === undefined || path.startsWith("//") || path.split("/").includes(".."))
    return deferNow("tick checkout path needs Python");
  const selected = absPath(path, env.cwd, undefined) ?? path;
  if (statSync(selected, { throwIfNoEntry: false })?.isDirectory() !== true)
    return deferNow("tick checkout path needs Python");
  const policy = policyAt(selected);
  const effective = policy.found ? selected : checkoutRoot(selected, env.env);
  if (effective !== root) {
    if (effective !== selected) policyAt(effective);
    return deferNow("tick policy from another directory needs Python");
  }
  return effective === selected ? policy : policyAt(effective);
}

function policyPreference(policy: Policy, field: string, key: string): unknown {
  const raw = policy.fields.get(field);
  if (raw === undefined) return undefined;
  const options = typed(field, raw)?.[0];
  if (options?.size !== 1 || !options.has(key))
    return deferNow("repository policy overrides tick options");
  return options.get(key);
}

export function tickPreferences(
  policy: Policy,
  pref: (key: string) => unknown,
  vars: NodeJS.ProcessEnv,
): { nudgeZone: string; flagFast: boolean } {
  const boardZone = policyPreference(policy, "Board", "nudge_timezone");
  const usageFast = policyPreference(policy, "Usage", "flag_unapproved_fast");
  const zone = boardZone === "UTC" ? "UTC" : nudgeZone(boardZone, vars);
  return {
    nudgeZone: zone ?? nudgeZone(pref("board.nudge_timezone"), vars) ?? "UTC",
    flagFast:
      (typeof usageFast === "boolean" ? usageFast : pref("usage.flag_unapproved_fast")) !== false,
  };
}

/** Paths are resolved relative to the caller, including when a separate policy directory is selected. */
export function tickScope(env: BoardEnv, parsed: Parsed): BoardEnv {
  const flag = parsed.flags.get("--assets");
  if (typeof flag !== "string") return env;
  let path = expandUser(flag, env.env?.HOME ?? env.home);
  while (path?.startsWith("./") === true) path = path.slice(2);
  if (path === undefined || path === "" || lexical.test(path))
    return deferNow("tick assets path needs Python");
  const assetsPath = absPath(path, env.cwd, undefined) ?? path;
  return { ...env, assetsPath };
}
