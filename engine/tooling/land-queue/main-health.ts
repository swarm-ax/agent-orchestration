import type { GitHub } from "./github.ts";
import type { WorkflowJobSnapshot } from "./rest-reads.ts";
import { DEFAULT_CONFIG as CONFIG, type PullSnapshot } from "./types.ts";

const PUBLISH_WORKFLOW = "engine-publish.yml";
// Job names of the reusable build: "build / build (linux-x64)" and its assembly job.
const BUILD_JOB = /^build \/ /u;
const MAX_RUN_PAGES = 3;

export type MainHealth = { red?: string; note?: string };
type Reads = Pick<GitHub, "latestPushRunsRest" | "runJobsRest">;

/** The build result of one run over all its attempts; undefined when no attempt reached an end. */
function buildResult(jobs: WorkflowJobSnapshot[]): "success" | "failure" | undefined {
  const legs = new Map<string, WorkflowJobSnapshot | undefined>();
  for (const job of jobs.toSorted((a, b) => a.id - b.id)) {
    if (!BUILD_JOB.test(job.name)) continue;
    // A rerun that is queued, running or cancelled keeps the earlier result of its leg.
    const ended = job.conclusion === "success" || job.conclusion === "failure";
    legs.set(job.name, ended ? job : legs.get(job.name));
  }
  const results = [...legs.values()].map((job) => job?.conclusion);
  if (results.includes("failure")) return "failure";
  return results.length > 0 && results.every((r) => r === "success") ? "success" : undefined;
}

/**
 * Reads the last decisive engine build of the pushes to main. A successful run says its commit is
 * built or already published. Verify or release failures, cancelled runs and unfinished attempts say
 * nothing, so older runs decide. A failed read never stops the queue.
 */
export async function mainHealth(github: Reads, runUrl: string): Promise<MainHealth> {
  const link = (id: number) => runUrl.replace(/\/runs\/.*$/u, `/runs/${id}`);
  try {
    let undecided: number | undefined;
    for (let page = 1; page <= MAX_RUN_PAGES; page++) {
      const runs = await github.latestPushRunsRest(PUBLISH_WORKFLOW, page);
      for (const run of runs) {
        if (run.conclusion === "success") return {};
        const result = buildResult(await github.runJobsRest(run.id, true));
        if (result === "success") return {};
        if (result === "failure") return { red: link(run.id) };
        if (run.conclusion === "failure") undecided ??= run.id;
      }
      if (runs.length === 0) return {};
    }
    // Only failures and unfinished runs as far back as read: do not assume main builds.
    return undecided === undefined ? {} : { red: link(undecided) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { note: `- could not read the publication of main; not holding the queue: ${reason}` };
  }
}

export const redMainLine = (url: string): string =>
  `- main is red: the engine build failed in ${url}. Only urgent pulls are batched until a newer ` +
  `publication of main succeeds. If the failure is flaky, run gh run rerun --failed on that run; ` +
  `otherwise enqueue the fix with --urgent.`;

const has = (pull: PullSnapshot, label: string) =>
  pull.labels.some((name) => name.toLowerCase() === label);
const isQueued = (pull: PullSnapshot) =>
  has(pull, CONFIG.landLabel) || has(pull, CONFIG.urgentLabel);

/**
 * On a red main only urgent pulls, such as the fix, stay queued for this plan. The others read as
 * unqueued, so nothing is ejected or written, and the next plan reads the publications again.
 */
export async function holdOnRedMain(
  pulls: PullSnapshot[],
  github: Reads,
  runUrl: string,
  probing: boolean,
): Promise<{ candidates: PullSnapshot[]; ejects: boolean; lines: string[] }> {
  const open = { candidates: pulls, ejects: !probing, lines: [] };
  if (!pulls.some(isQueued)) return open;
  const { red, note } = await mainHealth(github, runUrl);
  if (red === undefined) return { ...open, lines: note === undefined ? [] : [note] };
  const candidates = pulls.map((pull) =>
    has(pull, CONFIG.urgentLabel) ? pull : { ...pull, labels: [] },
  );
  return { candidates, ejects: false, lines: [redMainLine(red)] };
}
