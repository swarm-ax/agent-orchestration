import { failedLeafJobs, observeJobs, type Actions, type Job, type Results } from "./actions.ts";
import { classifyFailure } from "./classify.ts";
import type { Deps, Input } from "./coordinator.ts";
import { fetchBaseAndHeads } from "./git-ops.ts";
import { GitHubError } from "./github.ts";
import { isQueueLabel, keyOf, MAIN, REMOTE, SHADOW, WORKFLOW } from "./live.ts";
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
  const scopedJobs = blocked ? evidence : jobs;
  const failedJobs = failedLeafJobs(scopedJobs);
  const failed = (
    await Promise.all(failedJobs.map((job, index) => failureDetails(actions, job, index, decision)))
  ).flat();
  return { decision, failed, jobUrl: failedJobs[0]?.html_url ?? "", nowMs, jobs: scopedJobs };
}

async function failureDetails(
  actions: Actions,
  job: Job,
  index: number,
  decision: FailureDecision,
): Promise<string[]> {
  const link = index === 0 ? "" : ` (${job.html_url})`;
  const heading = `- ${job.name}: ${job.steps.map((step) => step.name).join(", ")}${link}`;
  const excerpt =
    decision.action === "eject" && job.id !== undefined && actions.jobFailureExcerpt
      ? await actions.jobFailureExcerpt(job.id).catch(() => [])
      : [];
  return [heading, ...excerpt.map((line) => `  - ${codeSpan(line)}`)];
}

function codeSpan(line: string): string {
  const runs = [...line.matchAll(/`+/gu)].map(([ticks]) => ticks.length);
  const fence = "`".repeat(1 + Math.max(0, ...runs));
  // A scheme at the end of a truncated excerpt needs a value for the final credential scrub.
  const text = line.replace(/(?:Bearer|\bauthorization:\s*(?:basic|bearer))\s*$/iu, "$& ***");
  return `${fence} ${text} ${fence}`;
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

async function queuedMembers(github: Deps["github"], wal: ActiveWal): Promise<boolean[]> {
  const open = await github.openPulls();
  const queued = new Set(open.filter((pull) => pull.labels.some(isQueueLabel)).map(keyOf));
  return wal.pulls.filter((pull) => pull.external !== true).map((pull) => queued.has(keyOf(pull)));
}

export async function replanAfterFailure(
  github: Deps["github"],
  wal: ActiveWal,
  action: FailureDecision["action"],
): Promise<boolean> {
  // Only a batch with no member left is obsolete; a pass never gets here.
  return action !== "pass" && !(await queuedMembers(github, wal)).includes(true);
}

async function waitForRun(deps: Deps, wal: ActiveWal, prior: number | undefined, empty: boolean) {
  if (prior !== undefined && prior === wal.validationRunId && empty) {
    await deps.github.cancelRun(prior);
    // Normal cancellation can leave the publisher running. Keep its WAL until completion.
    return `batch ${wal.batchId}: requested cancellation of run ${prior}; waiting for completion`;
  }
  return `batch ${wal.batchId} still runs in ${prior}`;
}

export async function recover(
  deps: Deps,
  wal: ActiveWal,
  runId: number,
  prefix = SHADOW,
): Promise<string | undefined> {
  const { github, actions, now } = deps;
  const shadow = prefix === SHADOW;
  const mode = shadow ? "shadow" : "live";
  if (!wal.tempBranch.startsWith(prefix)) return `batch ${wal.batchId} is not a ${mode} batch`;
  // Read at entry: the queue reads below take long enough to cross the deadline.
  const backingOff = (wal.notBeforeMs ?? 0) > now();
  if (shadow && backingOff) return `batch ${wal.batchId} is backing off`;
  const match = { batchId: wal.batchId, sinceMs: wal.updatedAt - 60_000 };
  const prior = wal.validationRunId ?? (await github.findDispatchedRun(WORKFLOW, MAIN, match));
  const run = prior === undefined || prior === runId ? undefined : await actions.run(prior);
  const queued = shadow ? undefined : await queuedMembers(github, wal);
  if (run && run.status !== "completed")
    return waitForRun(deps, wal, prior, queued?.includes(true) === false);
  // An armed backoff also holds a withdrawn batch: releasing it early would let its wake timer
  // replace the next batch's pending run in the same lane.
  if (backingOff) return `batch ${wal.batchId} is backing off`;
  if (queued?.includes(true) === false) return undefined;
  return retryCompleted(deps, wal, prior, run?.run_attempt);
}

function retryCompleted(
  deps: Deps,
  wal: ActiveWal,
  prior: number | undefined,
  attempt: number | undefined,
) {
  const { repo, github } = deps;
  const { kind } = state.reconcileWal(repo, fetchBaseAndHeads(repo, REMOTE, MAIN, []), wal);
  const spent = attempt === undefined || attempt >= wal.attempt + wal.infraRetries;
  if (kind !== "resume-batch" || spent || prior === undefined) return undefined;
  return rerun(github, prior, wal.batchId);
}

async function rerun(github: Deps["github"], runId: number, batchId: string) {
  try {
    await github.rerunFailedJobs(runId);
  } catch (error) {
    if (error instanceof GitHubError && error.status >= 400 && error.status < 500) return undefined;
    throw error;
  }
  return `batch ${batchId}: asked run ${runId} to rerun its failed jobs`;
}
