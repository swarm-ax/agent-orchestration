import { resolve } from "node:path";

import { openAssets } from "../../host/assets.ts";
import { printable } from "../../host/text.ts";
import type { CommandResult } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { checkPolicy, requireHost, type Host } from "./host.ts";
import type { PlansEnv } from "./plan-file.ts";

export type ReadHost = Pick<Host, "prefixes" | "folded">;

/** A result with admitted non-ASCII text. */
export const show = (env: PlansEnv, lines: readonly string[]): CommandResult => ({
  status: "handled",
  exitCode: 0,
  stdout: printable(lines.map((line) => line + "\n").join(""), env.env),
  stderr: "",
});

/**
 * `requireHost` for a form that only reads: an existing assets file is taken through the host
 * layer, which admits non-ASCII text, provider aliases and harness thread variables.
 */
export function readHost(env: PlansEnv): ReadHost {
  if (isAbsent(resolve(env.cwd, env.assetsPath)))
    return requireHost(env, { policy: true, gates: false });
  const { board } = openAssets(env);
  checkPolicy(env);
  return board;
}
