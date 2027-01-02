import type { CliDeps } from "./cli.ts";
import { redact } from "./git-ops.ts";
import { heldBatches, type ActiveWal, type QueueWal } from "./state.ts";
import { DEFAULT_CONFIG, type PullSnapshot } from "./types.ts";
import { changeAroundWake } from "./watch-hooks.ts";

type RestPull = Pick<PullSnapshot, "number" | "headSha" | "labels">;
type Wake = (
  deps: CliDeps,
  needed?: () => Promise<boolean>,
  ignoreRunIds?: ReadonlySet<number>,
) => Promise<number>;
type CancelOutcome =
  | { kind: "cancelled" | "conflict"; runId: number }
  | { kind: "completed" | "no-run" | "publishing" | "unknown" };
type ResolvedRun = { kind: "found"; runId: number } | { kind: "completed" | "no-run" | "unknown" };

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

async function resolveRunId(deps: CliDeps, batch: ActiveWal): Promise<ResolvedRun> {
  if (batch.validationRunId !== undefined) return { kind: "found", runId: batch.validationRunId };
  let found: Awaited<ReturnType<CliDeps["github"]["findActiveBatchRuns"]>>;
  try {
    found = await deps.github.findActiveBatchRuns(WORKFLOW, defaultBranch, {
      batchId: batch.batchId,
      sinceMs: Math.max(0, batch.updatedAt - 60_000),
    });
  } catch (error) {
    deps.out(
      `warning: could not look up run for obsolete batch ${batch.batchId}; skipping cancel (${redact(String(error))})`,
    );
    return { kind: "unknown" };
  }
  if (!found.complete) {
    deps.out(
      `warning: incomplete run list for obsolete batch ${batch.batchId}; skipping cancel; action: gh run list --workflow ${WORKFLOW} --repo ${deps.repo}`,
    );
    return { kind: "unknown" };
  }
  const active = found.runs.filter((run) => run.status !== "completed");
  if (active.length === 0) return { kind: found.runs.length > 0 ? "completed" : "no-run" };
  if (active.length > 1) {
    const ids = active.map((run) => run.id).join(", ");
    deps.out(
      `warning: ambiguous active runs for obsolete batch ${batch.batchId} (${ids}); skipping cancel; action: gh run list --workflow ${WORKFLOW} --repo ${deps.repo}`,
    );
    return { kind: "unknown" };
  }
  const [only] = active;
  return only === undefined ? { kind: "no-run" } : { kind: "found", runId: only.id };
}

async function verifyPublisherSafe(
  deps: CliDeps,
  batch: ActiveWal,
  runId: number,
): Promise<"safe" | "publishing" | "unknown"> {
  let result: Awaited<ReturnType<CliDeps["github"]["runJobsCompleteRest"]>>;
  try {
    result = await deps.github.runJobsCompleteRest(runId);
  } catch (error) {
    deps.out(
      `warning: could not inspect jobs for batch ${batch.batchId} run ${runId}; action: gh run view ${runId} --repo ${deps.repo} (${redact(String(error))})`,
    );
    return "unknown";
  }
  const publisher = result.jobs.find(
    (job) => PUBLISHER_JOBS.has(job.name) && job.conclusion !== "skipped",
  );
  if (publisher !== undefined) {
    deps.out(
      `note: batch ${batch.batchId} run ${runId} already reached ${publisher.name}; skipping cancel`,
    );
    return "publishing";
  }
  if (!result.complete) {
    deps.out(
      `warning: incomplete job list for batch ${batch.batchId} run ${runId}; skipping cancel; action: gh run view ${runId} --repo ${deps.repo}`,
    );
    return "unknown";
  }
  return "safe";
}

async function cancelObsoleteBatch(deps: CliDeps, batch: ActiveWal): Promise<CancelOutcome> {
  const resolved = await resolveRunId(deps, batch);
  if (resolved.kind !== "found") return resolved;
  const { runId } = resolved;

  let run: Awaited<ReturnType<CliDeps["github"]["workflowRunRest"]>>;
  try {
    run = await deps.github.workflowRunRest(runId);
  } catch (error) {
    deps.out(
      `warning: could not inspect batch ${batch.batchId} run ${runId}; action: gh run view ${runId} --repo ${deps.repo} (${redact(String(error))})`,
    );
    return { kind: "unknown" };
  }
  if (run === undefined || run.status === "completed") return { kind: "completed" };

  const safety = await verifyPublisherSafe(deps, batch, runId);
  if (safety !== "safe") return { kind: safety };

  try {
    const result = await deps.github.cancelRun(runId);
    if (result === "conflict") {
      deps.out(
        `note: batch ${batch.batchId} run ${runId} already completed or could not be cancelled (409)`,
      );
      return { kind: "conflict", runId };
    }
    deps.out(`cancelled: batch ${batch.batchId} run ${runId} (all PRs withdrawn)`);
    return { kind: "cancelled", runId };
  } catch (error) {
    deps.out(
      `warning: could not cancel batch ${batch.batchId} run ${runId}; action: gh run cancel ${runId} --repo ${deps.repo} (${redact(String(error))})`,
    );
    return { kind: "unknown" };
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
  const ignoreRunIds = new Set<number>();
  let wakeNow = false;
  let wakeIfOthers = false;
  for (const { wal: batch } of matching) {
    if (!(await isBatchEmptied(deps, batch, number, readOpen))) continue;
    const outcome = await cancelObsoleteBatch(deps, batch);
    if (outcome.kind === "cancelled" || outcome.kind === "conflict")
      ignoreRunIds.add(outcome.runId);
    if ((batch.notBeforeMs ?? 0) > nowMs) continue;
    if (outcome.kind === "cancelled") wakeNow = true;
    else if (
      outcome.kind === "completed" ||
      outcome.kind === "conflict" ||
      outcome.kind === "no-run"
    )
      wakeIfOthers = true;
  }
  const ignore = ignoreRunIds.size > 0 ? ignoreRunIds : undefined;
  if (wakeNow) return wake(deps, undefined, ignore);
  if (wakeIfOthers) return wake(deps, hasOtherQueued, ignore);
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
