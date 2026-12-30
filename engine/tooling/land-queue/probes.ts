export { attributedStep, attributionFiles, subsetTip } from "./attributed-step.ts";
export { AGGREGATES } from "./actions.ts";
export { planAttributedBisect } from "./attribution.ts";
export { extractFailurePaths } from "./failure-paths.ts";
import { canBisectInParallel } from "./bisect.ts";
import { planBatch } from "./planner.ts";
import type { Lane, Own, QueueWal } from "./state.ts";
import type { BatchEntry, BisectStep, PullSnapshot } from "./types.ts";

type Probe = Extract<BisectStep, { kind: "probe" }>;

export function canAttach(
  wal: QueueWal | null,
  probe: { lane: Lane; baseSha: string; prNumbers: number[] },
): boolean {
  if (wal === null || wal.batchId === null) return true;
  if (wal.version === 1) return false;
  return wal.probes.every(
    ({ lane, baseSha, pulls }) =>
      lane !== probe.lane &&
      baseSha === probe.baseSha &&
      !pulls.some(({ number }) => probe.prNumbers.includes(number)),
  );
}

export function attachedTo(wal: QueueWal | null, lane: Lane): Own {
  if (wal?.version !== 2) return { lane, siblings: [] };
  return { lane, siblings: wal.probes, pendingBisect: wal.pendingBisect };
}

export const labelOnly = (pulls: PullSnapshot[], numbers: number[]): PullSnapshot[] =>
  pulls.map((pull) => (numbers.includes(pull.number) ? pull : { ...pull, labels: [] }));

export function independentSuffix(
  repo: string,
  baseSha: string,
  { prefix, suffix }: Probe,
  pulls: PullSnapshot[],
): string | undefined {
  if (!canBisectInParallel(prefix, suffix, pulls)) return undefined;
  const numbers = suffix.map(({ number }) => number);
  const { entries, mergeTipSha } = planBatch({ repo, baseSha, pulls: labelOnly(pulls, numbers) });
  const names = (items: readonly BatchEntry[]) =>
    items.map(({ number, headSha }) => `${number}:${headSha}`).join();
  return names(entries) === names(suffix) ? mergeTipSha : undefined;
}

export const probeInputs = (
  lane: Lane,
  baseSha: string,
  half: { entries: readonly BatchEntry[]; tree: string; depth: number },
): Record<string, string> => ({
  lane: String(lane),
  pr_numbers: half.entries.map(({ number }) => number).join(),
  bisect_depth: String(half.depth),
  base_sha: baseSha,
  probe_tree: half.tree,
});
