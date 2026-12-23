import { resolve } from "node:path";

import { openAssets } from "../../host/assets.ts";
import { printable, utf8Io } from "../../host/text.ts";
import type { CommandResult } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { checkPolicy, requireHost, type Host } from "./host.ts";
import type { PlansEnv } from "./plan-file.ts";

export type ReadHost = Pick<Host, "prefixes" | "folded">;

export const show = (env: PlansEnv, lines: readonly string[]): CommandResult => ({
  status: "handled",
  exitCode: 0,
  stdout: printable(lines.map((line) => line + "\n").join(""), env.env),
  stderr: "",
});

/** `requireHost` for a form that only reads: an existing assets file goes through the host layer. */
export function readHost(env: PlansEnv): ReadHost {
  utf8Io(env.env);
  if (isAbsent(resolve(env.cwd, env.assetsPath)))
    return requireHost(env, { policy: true, gates: false });
  const { board } = openAssets(env);
  checkPolicy(env);
  return board;
}
