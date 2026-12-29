/**
 * The retirement `land-check` runs after a merge: an installed `swarmready` only, never a
 * download, and a report instead of a throw.
 */
import { isGitStateEnv } from "../../core/entry.ts";
import { githubRepoOf } from "./github-repo.ts";
import { retireInstalled, type RetireReport } from "./swarmready-adapter.ts";
import type { RetireRequest } from "./swarmready-call.ts";

/** How a confirmed merge retires the branch's checkout; only a test passes another. */
export type Retire = (request: RetireRequest) => RetireReport;

export function retireBranch(
  env: Readonly<Record<string, string | undefined>>,
  where: { repoDir: string; assetsFile: string },
  branch: string,
  retire: Retire = retireInstalled,
): RetireReport {
  const child: NodeJS.ProcessEnv = { AO_SWARMREADY_AUTO_INSTALL: "0" };
  for (const [key, value] of Object.entries(env))
    if (key !== "AO_SWARMREADY_AUTO_INSTALL" && !isGitStateEnv(key)) child[key] = value;
  const request: RetireRequest = {
    repoDir: where.repoDir,
    operation: "retire",
    mode: "auto",
    assetsFile: where.assetsFile,
    branch,
    env: child,
  };
  const githubRepo = githubRepoOf(where.repoDir, child);
  if (githubRepo !== undefined) request.githubRepo = githubRepo;
  return retire(request);
}
