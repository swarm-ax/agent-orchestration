import type { Cycle } from "./certify.ts";
import type { GitHub } from "./github.ts";
import type { ActiveWal } from "./state.ts";

export type GreenPair = { run: string; attempt: string; base: string };

export type ProbeReporting = {
  github: Pick<GitHub, "statusesRest">;
  reportGreenPair?: (pair: GreenPair) => void;
};

export async function recordGreenProbe(
  cycle: Cycle & ProbeReporting,
  wal: ActiveWal,
): Promise<void> {
  try {
    await postProbe(cycle, wal);
  } catch (error) {
    cycle.log.push(`- could not record the green bisection probe: ${String(error)}`);
  }
}

async function postProbe(cycle: Cycle & ProbeReporting, wal: ActiveWal): Promise<void> {
  const { input, actionsStatus, github, runUrl, reportGreenPair } = cycle;
  if (reportGreenPair === undefined || input.bisectDepth === 0) return;
  const match = /^n([1-9]\d*)-([1-9]\d*)-([LR])$/u.exec(wal.batchId);
  const [, run, attempt, side] = match ?? [];
  if (run === undefined || attempt === undefined || side === undefined) return;
  const base = wal.baseSha;
  const context = `ao-land-bisect-${run}-${attempt}`;
  const target_url = `${runUrl}/attempts/${input.runAttempt}`;
  await actionsStatus.postStatus(base, {
    state: "success",
    context: `${context}-${side}`,
    description: "Bisection probe passed validation",
    target_url,
  });
  const sibling = `${context}-${side === "L" ? "R" : "L"}`;
  const statuses = await github.statusesRest(base);
  if (
    statuses.some(
      (status) =>
        status["context"] === sibling &&
        status["state"] === "success" &&
        (status["creator"] as { login?: string } | undefined)?.login === "github-actions[bot]",
    )
  ) {
    cycle.log.push(`bisect-both-halves-green: run ${run}, attempt ${attempt}, base ${base}`);
    reportGreenPair({ run, attempt, base });
  }
}
