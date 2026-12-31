import type { GitHub } from "./github.ts";
import type { WorkflowJobSnapshot } from "./rest-reads.ts";
import { DEFAULT_CONFIG as CONFIG, type PullSnapshot } from "./types.ts";

const PUBLISH_WORKFLOW = "engine-publish.yml";
// Job names of the reusable build: "build / build (linux-x64)" and its assembly job.
const BUILD_JOB = /^build \/ /u;
const ASSEMBLY_JOB = "build / engine-assemble";
export type MainHealth = { red?: string; note?: string };
type Reads = Pick<GitHub, "latestPushRunsRest" | "runJobsRest">;

/**
 * The build result of one run over all its attempts. Green needs the assembly job and every seen leg
 * to have ended well; until then an earlier failed attempt keeps the run red, so a rerun cannot
 * release the queue halfway. Undefined says nothing about the build.
 */
function buildResult(jobs: WorkflowJobSnapshot[]): "success" | "failure" | undefined {
  const legs = new Map<string, string | null | undefined>();
  let failed = false;
  for (const job of jobs.toSorted((a, b) => a.id - b.id)) {
    if (!BUILD_JOB.test(job.name)) continue;
    // A rerun that is queued, running or cancelled keeps the earlier result of its leg.
    const ended = job.conclusion === "success" || job.conclusion === "failure";
    legs.set(job.name, ended ? job.conclusion : legs.get(job.name));
    failed ||= job.conclusion === "failure";
  }
  const green =
    legs.get(ASSEMBLY_JOB) === "success" && [...legs.values()].every((r) => r === "success");
  if (green) return "success";
  return failed ? "failure" : undefined;
}

/**
 * Reads the last decisive engine build of the pushes to main. A successful run says its commit is
 * built or already published. Verify or release failures, cancelled runs and unfinished attempts say
 * nothing, so older runs decide. A failed read never stops the queue.
 */
export async function mainHealth(github: Reads, runUrl: string): Promise<MainHealth> {
  const link = (id: number) => runUrl.replace(/\/runs\/.*$/u, `/runs/${id}`);
  try {
    // No page or run limit: any limit either forgets a broken build or holds on an unbroken one.
    // A success ends the read, so the history read is only the pushes since the last one.
    for (let page = 1; ; page++) {
      const runs = await github.latestPushRunsRest(PUBLISH_WORKFLOW, page);
      if (runs.length === 0) return {};
      for (const run of runs) {
        if (run.conclusion === "success") return {};
        const result = buildResult(await github.runJobsRest(run.id, true));
        if (result === "success") return {};
        if (result === "failure") return { red: link(run.id) };
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { note: `- could not read the publication of main; not holding the queue: ${reason}` };
  }
}

const redMainLine = (url: string): string =>
  `- main is red: the engine build failed in ${url}. Only urgent pulls are batched until a newer ` +
  `publication of main succeeds. If the failure is flaky, run gh run rerun --failed on that run; ` +
  `otherwise enqueue the fix with --urgent.`;

const has = (pull: PullSnapshot, label: string) =>
  pull.labels.some((name) => name.toLowerCase() === label);
const isQueued = (pull: PullSnapshot) =>
  has(pull, CONFIG.landLabel) || has(pull, CONFIG.urgentLabel);

/**
 * On a red main only urgent pulls, such as the fix, stay queued for this plan. The others read as
 * unqueued, so none of them is ejected or written, and the next plan reads the publications again.
 */
export async function holdOnRedMain(
  pulls: PullSnapshot[],
  github: Reads,
  runUrl: string,
): Promise<{ candidates: PullSnapshot[]; lines: string[] }> {
  const open = { candidates: pulls, lines: [] };
  if (!pulls.some(isQueued)) return open;
  const { red, note } = await mainHealth(github, runUrl);
  if (red === undefined) return { ...open, lines: note === undefined ? [] : [note] };
  const candidates = pulls.map((pull) =>
    has(pull, CONFIG.urgentLabel) ? pull : { ...pull, labels: [] },
  );
  return { candidates, lines: [redMainLine(red)] };
}
