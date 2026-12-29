import type { Job } from "./actions.ts";
import { AGGREGATES } from "./actions.ts";
import { planAttributedBisect } from "./attribution.ts";
import type { PullFiles } from "./attribution.ts";
import type { Cycle } from "./certify.ts";
import { extractFailurePaths } from "./failure-paths.ts";
import { git } from "./git-ops.ts";
import { planBatch } from "./planner.ts";
import type { ActiveWal } from "./state.ts";
import { DEFAULT_CONFIG as CONFIG } from "./types.ts";
import type { BatchEntry, BisectStep, PullSnapshot } from "./types.ts";

type Probe = Extract<BisectStep, { kind: "probe" }>;
export async function attributedStep(
  cycle: Cycle,
  wal: ActiveWal,
  step: Probe,
  entries: BatchEntry[],
  pulls: PullSnapshot[],
  jobs: Job[],
): Promise<Probe> {
  const { repo, log } = cycle;
  const depth = cycle.input.bisectDepth;
  let chosen = step;
  try {
    const evidence = attributionFiles(repo, wal.baseSha, wal.candidateSha, entries, pulls);
    if (!evidence || jobs.some((job) => job.annotationsUnavailable))
      throw new Error("evidence unavailable");
    const annotations = jobs.flatMap((job) => job.annotations ?? []);
    let paths = extractFailurePaths(annotations, evidence.tree);
    if (!paths.ambiguous && paths.primary.length + paths.secondary.length === 0) {
      const job = jobs.find(
        (item) =>
          item.conclusion === "failure" && item.id !== undefined && !AGGREGATES.includes(item.name),
      );
      if (job?.id !== undefined && cycle.actions.jobLogTail)
        paths = extractFailurePaths(
          annotations,
          evidence.tree,
          await cycle.actions.jobLogTail(job.id),
        );
    }
    const partition = planAttributedBisect(paths, evidence.files, depth, CONFIG.maxBisectDepth);
    if (partition.reason === null) {
      const left = new Set(partition.left.map(({ number }) => number));
      const prefix = entries.filter(({ number }) => left.has(number));
      const suffix = entries.filter(({ number }) => !left.has(number));
      const tip = subsetTip(repo, wal.baseSha, prefix, pulls);
      if (tip === undefined) throw new Error("subset unavailable");
      log.push(
        `bisect attribution: suspect ${suffix.map(({ number }) => `#${number}`).join(", ")}`,
      );
      chosen = { ...step, prefix, suffix, probeCommitSha: tip };
    } else log.push(`bisect attribution fallback: ${partition.reason}`);
  } catch {
    log.push("bisect attribution fallback: evidence unavailable");
  }
  return chosen;
}

// A missing object or incomplete diff makes all attribution evidence unusable.
export function attributionFiles(
  repo: string,
  base: string,
  candidate: string,
  entries: readonly BatchEntry[],
  pulls: PullSnapshot[],
): { tree: Set<string>; files: PullFiles[] } | undefined {
  try {
    const paths = (args: string[]) => git(repo, args).split("\0").filter(Boolean);
    const tree = new Set(paths(["ls-tree", "-r", "--name-only", "-z", candidate]));
    const files = entries.map(({ number, headSha }) => {
      const baseCommit = git(repo, ["merge-base", base, headSha]);
      const pull = pulls.find((item) => item.number === number && item.headSha === headSha);
      if (!pull) throw new Error("pull changed");
      const parent = pulls.find(
        (item) =>
          pull.baseRef !== CONFIG.defaultBranch &&
          item.state === "OPEN" &&
          !item.isFork &&
          item.headRef === pull.baseRef,
      );
      return {
        number,
        files: new Set(paths(["diff", "--name-only", "-z", baseCommit, headSha])),
        parentNumbers: parent ? [parent.number] : [],
      };
    });
    return { tree, files };
  } catch {
    return undefined;
  }
}

export function subsetTip(
  repo: string,
  baseSha: string,
  entries: readonly BatchEntry[],
  pulls: PullSnapshot[],
  plan: typeof planBatch = planBatch,
): string | undefined {
  try {
    const planned = plan({
      repo,
      baseSha,
      pulls: pulls.map((pull) =>
        entries.some(({ number }) => number === pull.number) ? pull : { ...pull, labels: [] },
      ),
    });
    const names = (items: readonly BatchEntry[]) =>
      items.map(({ number, headSha }) => `${number}:${headSha}`).join();
    return names(planned.entries) === names(entries) ? planned.mergeTipSha : undefined;
  } catch {
    return undefined;
  }
}
