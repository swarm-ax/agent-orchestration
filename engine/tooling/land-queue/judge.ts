import { observeJobs, type Job } from "./actions.ts";
import { classifyFailure } from "./classify.ts";
import type { Deps, Input } from "./coordinator.ts";
import type { ActiveWal } from "./state.ts";
import { DEFAULT_CONFIG as CONFIG, type FailureDecision } from "./types.ts";

export { formatFailureSummary } from "./classify.ts";

type Verdict = {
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
  { runId, results, bisectDepth }: Input,
): Promise<Verdict> {
  const { preflight = "skipped", "preflight-base": base = "skipped", ...suites } = results;
  const blocked = preflight === "failure" || preflight === "cancelled";
  const green =
    !blocked &&
    CONFIG.requiredSuites.every((suite) => suites[suite] === "success") &&
    CONFIG.optionalSuites.every((suite) =>
      [undefined, "success", "skipped"].includes(suites[suite]),
    );
  const jobs = green ? [] : await actions.badJobs(runId);
  const nowMs = now();
  const batchSize = wal.pulls.length;
  const observation = { batchSize, infraRetries: wal.infraRetries, nowMs };
  // A missing green baseline or an exhausted split would otherwise blame unverified pulls.
  const hold = batchSize === 1 ? base !== "success" : bisectDepth >= CONFIG.maxBisectDepth;
  const checks = jobs.filter((job) => job.name.startsWith("preflight / "));
  const evidence = checks.length === 1 && checks.every(candidateCheck) ? checks : [];
  const decision = !blocked
    ? classifyFailure({ ...observation, steps: observeJobs(suites, jobs) })
    : classifyFailure({
        ...observation,
        requiredSuites: ["preflight"],
        steps: observeJobs({ preflight }, preflight === "failure" && !hold ? evidence : []),
        ...(hold && preflight === "failure" && { maxInfraRetries: 0 }),
      });
  const failed = jobs.map((job) => `- ${job.name}: ${job.steps.map((s) => s.name).join()}`);
  return { decision, failed, jobUrl: jobs[0]?.html_url ?? "", nowMs, jobs };
}
