import { observeJobs, type Job, type Results } from "./actions.ts";
import { classifyFailure } from "./classify.ts";
import type { Deps, Input } from "./coordinator.ts";
import { MAIN, WORKFLOW } from "./live.ts";
import * as state from "./state.ts";
import type { ActiveWal, QueueWal } from "./state.ts";
import { DEFAULT_CONFIG as CONFIG, type FailureDecision } from "./types.ts";

export { formatFailureSummary } from "./classify.ts";
const SUITES = [...CONFIG.requiredSuites, ...CONFIG.optionalSuites];

export type Verdict = {
  decision: FailureDecision;
  failed: string[];
  jobUrl: string;
  nowMs: number;
  jobs: Job[];
};

function candidateCheck(job: Job) {
  return (
    job.conclusion === "failure" &&
    job.steps.length === 1 &&
    job.steps[0]?.name === "Check types and lint"
  );
}

export async function judge(
  { actions, now }: Pick<Deps, "actions" | "now">,
  wal: Pick<ActiveWal, "infraRetries" | "pulls">,
  { runId, results, bisectDepth, failedSuite }: Input,
): Promise<Verdict> {
  const { preflight = "skipped", "preflight-base": base = "skipped", ...suites } = results;
  const blocked = preflight === "failure" || preflight === "cancelled";
  const green =
    !blocked &&
    CONFIG.requiredSuites.every((suite) => suites[suite] === "success") &&
    CONFIG.optionalSuites.every((suite) =>
      [undefined, "success", "skipped"].includes(suites[suite]),
    );
  const bad = green ? [] : await actions.badJobs(runId);
  const jobs =
    failedSuite === undefined ? bad : bad.filter((job) => job.name.startsWith(`${failedSuite} / `));
  const nowMs = now();
  const batchSize = wal.pulls.length;
  const observation = { batchSize, infraRetries: wal.infraRetries, nowMs };
  // A missing green baseline or an exhausted split would otherwise blame unverified pulls.
  const hold = batchSize === 1 ? base !== "success" : bisectDepth >= CONFIG.maxBisectDepth;
  const checks = jobs.filter((job) => job.name.startsWith("preflight / "));
  const evidence = checks.length === 1 && checks.every(candidateCheck) ? checks : [];
  const decision = !blocked
    ? classifyFailure({
        ...observation,
        steps: observeJobs(suites, jobs),
        ...(failedSuite === undefined ? {} : { requiredSuites: [failedSuite] }),
      })
    : classifyFailure({
        ...observation,
        requiredSuites: ["preflight"],
        steps: observeJobs({ preflight }, preflight === "failure" && !hold ? evidence : []),
        ...(hold && preflight === "failure" && { maxInfraRetries: 0 }),
      });
  const failed = jobs.map((job) => `- ${job.name}: ${job.steps.map((s) => s.name).join()}`);
  return { decision, failed, jobUrl: jobs[0]?.html_url ?? "", nowMs, jobs };
}

export async function wakeAfterBackoff(deps: Deps, input: Input, lines: string[]): Promise<void> {
  if (deps.backoffWake !== true) return;
  const batchId = `w${input.runId}-${input.runAttempt}`;
  try {
    await deps.github.dispatchWorkflow(
      WORKFLOW,
      MAIN,
      { batchId },
      {
        batch_id: batchId,
        backoff_wake: "true",
        lane: String(input.lane),
      },
    );
  } catch (error) {
    lines.push(
      `- could not schedule the backoff wake: ${String(error)}; to wake manually: gh workflow run ${WORKFLOW} --ref ${MAIN} -f lane=${input.lane}`,
    );
  }
}

export async function finalizeFailedBatch(
  stored: QueueWal | null,
  input: Input,
  prefix: "land/batch-" | "land/shadow-",
  deps: Pick<Deps, "actions" | "now">,
  finalize: (verdict?: Verdict) => Promise<string[]>,
): Promise<{ lines: string[]; cancel: boolean }> {
  const { batchId, candidateSha, runId, runAttempt, failedSuite } = input;
  const { wal } =
    state
      .heldBatches(stored)
      .find(
        ({ wal: batch }) =>
          batch.batchId === batchId &&
          batch.candidateSha === candidateSha &&
          batch.validationRunId === runId &&
          batch.tempBranch === `${prefix}${batchId}`,
      ) ?? {};
  if (wal === undefined)
    return { lines: [`batch ${batchId} is no longer active; nothing to do`], cancel: false };
  // These are written by the finalizers before requesting cancellation. A retry increments
  // the expected attempt; a backoff closes that attempt without requesting another retry.
  const expectedAttempt = wal.attempt + wal.infraRetries;
  if (
    runAttempt < expectedAttempt ||
    (runAttempt === expectedAttempt && (wal.notBeforeMs ?? 0) > 0)
  )
    return { lines: [`batch ${batchId} already judged in attempt ${runAttempt}`], cancel: false };
  let verdict: Verdict | undefined;
  if (failedSuite !== undefined) {
    if (runAttempt !== expectedAttempt)
      return { lines: ["manual rerun: the final judge will use all suite results"], cancel: false };
    verdict = await judge(deps, wal, input);
    const { decision } = verdict;
    if (decision.action !== "bisect" && decision.action !== "eject") {
      const detail =
        decision.action === "pass" ? "pass" : `${decision.action} (${decision.failureClass})`;
      return { lines: [`${failedSuite}: ${detail}; deferring to the final judge`], cancel: false };
    }
  }
  return { lines: await finalize(verdict), cancel: failedSuite !== undefined };
}

export function parseResults(
  read: (name: string, valid: RegExp, fallback?: string) => string,
  final: boolean,
  optional: readonly string[],
): Pick<Input, "failedSuite" | "results"> {
  const failedSuite = read(
    "failed-suite",
    final ? new RegExp(`^(?:${SUITES.join("|")})?$`, "u") : /^$/u,
  );
  const full = failedSuite === "";
  const req = final && full ? /^(?:success|failure|cancelled|skipped)$/u : /^$/u;
  const opt = full ? /^(?:success|failure|cancelled|skipped)?$/u : /^$/u;
  const entries = [
    ...CONFIG.requiredSuites.map((suite) => [suite, read(suite, req)]),
    ...optional.map((suite) => [suite, read(suite, opt)]).filter(([, v]) => v !== ""),
  ];
  const results = full
    ? (Object.fromEntries(entries) as Results)
    : ({ [failedSuite]: "failure" } as Results);
  return { ...(full ? {} : { failedSuite }), results };
}
