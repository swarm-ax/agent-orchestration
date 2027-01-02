import type { CliDeps } from "./cli.ts";
import { redact } from "./git-ops.ts";
import { GitHubError } from "./github.ts";
import { heldBatches, type ActiveWal, type QueueWal } from "./state.ts";
import { DEFAULT_CONFIG, type PullSnapshot } from "./types.ts";
import { changeAroundWake } from "./watch-hooks.ts";

type RestPull = Pick<PullSnapshot, "number" | "headSha" | "labels">;
type Wake = (deps: CliDeps, needed?: () => Promise<boolean>) => Promise<number>;
type CancelOutcome = "cancelled" | "completed" | "no-run" | "publishing" | "unknown";

const WORKFLOW = "land-queue.yml";
const SHADOW = "land/shadow-";
const PUBLISHER_JOBS = new Set(["certify-and-land", "finalize"]);
const { landLabel: LAND, urgentLabel: URGENT, defaultBranch } = DEFAULT_CONFIG;

const queueLabels = ({ labels }: Pick<RestPull, "labels">) =>
  labels.filter((name) => [LAND, URGENT].includes(name.toLowerCase()));

function readWalSafe(deps: CliDeps): { ok: true; wal: QueueWal | null } | { ok: false } {
  try {
    return { ok: true, wal: deps.readState?.() ?? null };
  } catch (error) {
    deps.out(
      `warning: could not read queue state; skipping active batch cancel (${redact(String(error))})`,
    );
    return { ok: false };
  }
}

async function isBatchEmptied(
  deps: CliDeps,
  batch: ActiveWal,
  withdrawnPr: number,
  readOpen: () => Promise<readonly RestPull[]>,
): Promise<boolean> {
  const others = batch.pulls.filter(
    (member) => member.external !== true && member.number !== withdrawnPr,
  );
  if (others.length === 0) return true;
  let open: readonly RestPull[];
  try {
    open = await readOpen();
  } catch (error) {
    deps.out(
      `warning: could not verify remaining members of batch ${batch.batchId}; skipping cancel (${redact(String(error))})`,
    );
    return false;
  }
  const queuedKeys = new Set(
    open.filter((pull) => queueLabels(pull).length > 0).map((p) => `${p.number}:${p.headSha}`),
  );
  return !others.some((member) => queuedKeys.has(`${member.number}:${member.headSha}`));
}

async function resolveRunId(
  deps: CliDeps,
  batch: ActiveWal,
): Promise<{ ok: true; runId: number | undefined } | { ok: false }> {
  if (batch.validationRunId !== undefined) return { ok: true, runId: batch.validationRunId };
  try {
    const runId = await deps.github.findDispatchedRun(WORKFLOW, defaultBranch, {
      batchId: batch.batchId,
      sinceMs: Math.max(0, batch.updatedAt - 60_000),
    });
    return { ok: true, runId };
  } catch (error) {
    deps.out(
      `warning: could not look up run for obsolete batch ${batch.batchId}; skipping cancel (${redact(String(error))})`,
    );
    return { ok: false };
  }
}

async function cancelObsoleteBatch(deps: CliDeps, batch: ActiveWal): Promise<CancelOutcome> {
  const found = await resolveRunId(deps, batch);
  if (!found.ok) return "unknown";
  const { runId } = found;
  if (runId === undefined) return "no-run";

  let run: Awaited<ReturnType<CliDeps["github"]["workflowRunRest"]>>;
  try {
    run = await deps.github.workflowRunRest(runId);
  } catch (error) {
    deps.out(
      `warning: could not inspect batch ${batch.batchId} run ${runId}; action: gh run view ${runId} --repo ${deps.repo} (${redact(String(error))})`,
    );
    return "unknown";
  }
  if (run === undefined || run.status === "completed") return "completed";

  let jobs: Awaited<ReturnType<CliDeps["github"]["runJobsRest"]>>;
  try {
    jobs = await deps.github.runJobsRest(runId);
  } catch (error) {
    deps.out(
      `warning: could not inspect jobs for batch ${batch.batchId} run ${runId}; action: gh run view ${runId} --repo ${deps.repo} (${redact(String(error))})`,
    );
    return "unknown";
  }
  const publisher = jobs.find(
    (job) => PUBLISHER_JOBS.has(job.name) && job.conclusion !== "skipped",
  );
  if (publisher !== undefined) {
    deps.out(
      `note: batch ${batch.batchId} run ${runId} already reached ${publisher.name}; skipping cancel`,
    );
    return "publishing";
  }

  try {
    await deps.github.cancelRun(runId);
    deps.out(`cancelled: batch ${batch.batchId} run ${runId} (all PRs withdrawn)`);
    return "cancelled";
  } catch (error) {
    if (error instanceof GitHubError && error.status === 409) return "completed";
    deps.out(
      `warning: could not cancel batch ${batch.batchId} run ${runId}; action: gh run cancel ${runId} --repo ${deps.repo} (${redact(String(error))})`,
    );
    return "unknown";
  }
}

async function cancelAndWake(deps: CliDeps, number: number, wake: Wake): Promise<number> {
  const state = readWalSafe(deps);
  if (!state.ok) return 0;
  let openCache: Promise<readonly RestPull[]> | undefined;
  const readOpen = () => (openCache ??= deps.github.openPullsRest());
  const hasOtherQueued = async () =>
    (await readOpen()).some((o) => o.number !== number && queueLabels(o).length > 0);
  const held = heldBatches(state.wal);
  if (held.length === 0) return wake(deps, hasOtherQueued);

  const matching = held.filter(
    ({ wal: batch }) =>
      !batch.tempBranch.startsWith(SHADOW) &&
      batch.pulls.some((member) => member.external !== true && member.number === number),
  );
  if (matching.length === 0) return 0;

  const nowMs = (deps.now ?? Date.now)();
  let wakeNow = false;
  let wakeIfOthers = false;
  for (const { wal: batch } of matching) {
    if (!(await isBatchEmptied(deps, batch, number, readOpen))) continue;
    const outcome = await cancelObsoleteBatch(deps, batch);
    if ((batch.notBeforeMs ?? 0) > nowMs) continue;
    if (outcome === "cancelled") wakeNow = true;
    else if (outcome === "completed" || outcome === "no-run") wakeIfOthers = true;
  }
  if (wakeNow) return wake(deps);
  if (wakeIfOthers) return wake(deps, hasOtherQueued);
  return 0;
}

export async function withdraw(deps: CliDeps, number: number, wake: Wake): Promise<number> {
  for (const label of queueLabels(await deps.github.pullRest(number)))
    await deps.github.removeLabel(number, label);
  deps.out(`withdrawn: #${number}`);
  const { result } = await changeAroundWake(deps, number, { kind: "withdraw" }, () =>
    cancelAndWake(deps, number, wake),
  );
  return result;
}
