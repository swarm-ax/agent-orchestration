import { canBisectInParallel } from "./bisect.ts";
import { planBatch } from "./planner.ts";
import type { Lane, QueueWal } from "./state.ts";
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

export const labelOnly = (pulls: PullSnapshot[], numbers: number[]): PullSnapshot[] =>
  pulls.map((pull) => (numbers.includes(pull.number) ? pull : { ...pull, labels: [] }));

/** The tip of the suffix built directly on the base, or undefined when it cannot be tested alone. */
export function independentSuffix(
  repo: string,
  baseSha: string,
  { prefix, suffix }: Probe,
  pulls: PullSnapshot[],
): string | undefined {
  if (!canBisectInParallel(prefix, suffix, pulls)) return undefined;
  const numbers = suffix.map(({ number }) => number);
  const { entries, tipSha } = planBatch({ repo, baseSha, pulls: labelOnly(pulls, numbers) });
  const names = (items: readonly BatchEntry[]) =>
    items.map(({ number, headSha }) => `${number}:${headSha}`).join();
  return names(entries) === names(suffix) ? tipSha : undefined;
}
