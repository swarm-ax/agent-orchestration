/** What `handback` and `report` read from the caller's checkout, under the caller's environment. */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { expandUser, pyJoin, pyNormpath } from "../commands/shared/paths.ts";
import { hasDroppedGitStateEnv, runGit, spawnTextExec } from "../core/entry.ts";
import { strip } from "../core/yaml.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

/** A read-only Git answer from `cwd`, or undefined when Git refuses. */
export function gitAnswer(
  env: LedgerEnv,
  cwd: string,
  args: readonly string[],
): string | undefined {
  const caller = env.env ?? deferNow("the caller's environment is unknown");
  // Python hands Git the whole environment; defer on a Git state variable the engine would drop.
  if (hasDroppedGitStateEnv(caller)) deferNow("GIT_* variables need Python");
  // A relative selector names another repository once Python moves to the checkout root.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE"])
    if (caller[name] !== undefined && !isAbsolute(caller[name]))
      deferNow("relative Git selectors need Python");
  const run = runGit(spawnTextExec, args, { cwd, env: caller });
  return run.code === 0 ? strip(run.stdout) : undefined;
}

/** The checkout root, where Python runs every later Git query; undefined outside a checkout. */
export const checkoutRoot = (env: LedgerEnv): string | undefined =>
  gitAnswer(env, env.cwd, ["rev-parse", "--show-toplevel"]);

export function reportCommonDirectory(env: LedgerEnv, cwd: string): string | undefined {
  const common = gitAnswer(env, cwd, ["rev-parse", "--git-common-dir"]);
  if (common === undefined || common === "") return undefined;
  try {
    // Git's relative path starts at the physical directory even when cwd is a symlink.
    return realpathSync.native(pyJoin(cwd, common));
  } catch {
    deferNow("reporting Git common directory needs Python");
  }
}

/** Argparse can recover a missing checkout or print a corrected invocation. Let it do both. */
export function selectedReportDirectory(
  given: string,
  cwd: string,
  home: string | undefined,
): string {
  const expanded = expandUser(given, home);
  if (expanded === undefined || expanded.startsWith("//"))
    deferNow("reporting checkout path needs Python");
  const path = pyJoin(cwd, expanded);
  const normalized = pyNormpath(path);
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true)
    deferNow("reporting checkout resolution needs Python");
  if (
    path.split("/").includes("..") &&
    realpathSync.native(path) !== realpathSync.native(normalized)
  )
    deferNow("reporting checkout through a symlink and .. needs Python");
  return normalized;
}
