import type { GitHub } from "./github.ts";
import { DEFAULT_CONFIG as CONFIG, type PullSnapshot } from "./types.ts";

const PUBLISH_WORKFLOW = "engine-publish.yml";
// Job names of the reusable build: "build / build (linux-x64)" and its assembly job.
const BUILD_JOB = /^build \/ /u;
const MAX_FAILED_RUNS = 5;

export type MainHealth = { red?: string; note?: string };

/**
 * Reads whether the newest push publication that says something about the engine build of main failed
 * in a build job. A success says the engine of that commit is built or already published. A failure
 * outside the build (verify, attest, release) and a cancelled run say nothing, so older runs decide.
 * A failed read never stops the queue.
 */
export async function mainHealth(
  github: Pick<GitHub, "latestPushRunsRest" | "runJobsRest">,
  runUrl: string,
): Promise<MainHealth> {
  try {
    let failed = 0;
    for (const run of await github.latestPushRunsRest(PUBLISH_WORKFLOW)) {
      if (run.conclusion === "success") return {};
      if (run.conclusion !== "failure") continue;
      const jobs = await github.runJobsRest(run.id);
      if (jobs.some((job) => job.conclusion === "failure" && BUILD_JOB.test(job.name)))
        return { red: runUrl.replace(/\/runs\/.*$/u, `/runs/${run.id}`) };
      if (++failed === MAX_FAILED_RUNS) break;
    }
    return {};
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
  github: Pick<GitHub, "latestPushRunsRest" | "runJobsRest">,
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
