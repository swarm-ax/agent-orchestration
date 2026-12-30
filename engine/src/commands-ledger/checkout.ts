/** What `handback` and `report` read from the caller's checkout, under the caller's environment. */
import { isAbsolute } from "node:path";

import { hasDroppedGitStateEnv, runGit, spawnTextExec } from "../core/entry.ts";
import { strip } from "../core/yaml.ts";
import { defer as deferFeature, rejectInput, type LedgerEnv } from "./report-refusal.ts";

export { repoOf } from "../commands/ledger/log-repo.ts";
export { expandUser } from "../commands/shared/paths.ts";

/** A read-only Git answer from `cwd`, or undefined when Git refuses. */
export function gitAnswer(
  env: LedgerEnv,
  cwd: string,
  args: readonly string[],
): string | undefined {
  const caller = env.env ?? rejectInput("the caller's environment is unknown");
  // Python hands Git the whole environment; defer on a Git state variable the engine would drop.
  if (hasDroppedGitStateEnv(caller)) deferFeature("GIT_* variables need Python");
  // A relative selector names another repository once Python moves to the checkout root.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE"])
    if (caller[name] !== undefined && !isAbsolute(caller[name]))
      deferFeature("relative Git selectors need Python");
  const run = runGit(spawnTextExec, args, { cwd, env: caller });
  return run.code === 0 ? strip(run.stdout) : undefined;
}

/** The checkout root, where Python runs every later Git query; undefined outside a checkout. */
export const checkoutRoot = (env: LedgerEnv): string | undefined =>
  gitAnswer(env, env.cwd, ["rev-parse", "--show-toplevel"]);
