import type { GitHub } from "./github.ts";
import type { WorkflowJobSnapshot } from "./rest-reads.ts";
import { DEFAULT_CONFIG as CONFIG, type PullSnapshot } from "./types.ts";

const PUBLISH_WORKFLOW = "engine-publish.yml";
// Job names of the reusable build: "build / build (linux-x64)" and its assembly job.
const BUILD_JOB = /^build \/ /u;
const ASSEMBLY_JOB = "build / engine-assemble";
// Shared by every read below, so a slow forge cannot use up the plan job's own time limit.
const READ_BUDGET_MS = 120_000;
// How a job ends when it did not build; cancelled and skipped say nothing.
const FAILED = new Set<string | null>(["failure", "timed_out"]);
export type MainHealth = { red?: string; note?: string };
type Reads = Pick<GitHub, "within">;

/**
 * The build result of one run over all its attempts. The assembly needs every build leg, so its
 * latest ended result alone proves a good build. Without it, a build job that ever failed keeps the
 * run red, so a partial or cancelled rerun cannot release the queue. Undefined says nothing.
 */
function buildResult(jobs: WorkflowJobSnapshot[]): "success" | "failure" | undefined {
  const build = jobs.filter((job) => BUILD_JOB.test(job.name)).toSorted((a, b) => a.id - b.id);
  const assembly = build.findLast(
    (job) =>
      job.name === ASSEMBLY_JOB && (job.conclusion === "success" || FAILED.has(job.conclusion)),
  );
  if (assembly?.conclusion === "success") return "success";
  return build.some((job) => FAILED.has(job.conclusion)) ? "failure" : undefined;
}

/**
 * Reads the last decisive engine build of the pushes to main. A successful run says its commit is
 * built or already published. Verify or release failures, cancelled runs and unfinished attempts say
 * nothing, so older runs decide. A failed read never stops the queue.
 */
export async function mainHealth(
  github: Reads,
  runUrl: string,
  now: () => number = Date.now,
): Promise<MainHealth> {
  const window = { deadline: now() + READ_BUDGET_MS, signal: AbortSignal.timeout(READ_BUDGET_MS) };
  const reads = github.within(window);
  const link = (id: number) => runUrl.replace(/\/runs\/.*$/u, `/runs/${id}`);
  try {
    // No page or run limit: any limit either forgets a broken build or holds on an unbroken one.
    // A success ends the read, so the history read is only the pushes since the last one.
    for (let page = 1; ; page++) {
      const runs = await reads.latestPushRunsRest(PUBLISH_WORKFLOW, page);
      if (runs.length === 0) return {};
      for (const run of runs) {
        if (run.conclusion === "success") return {};
        const result = buildResult(await reads.runJobsRest(run.id, true));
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

/**
 * For an ejection at the end of a batch: its members are ejected as usual, and any other pull that a
 * red main holds reads as unqueued, so a failed urgent parent does not take its held children along.
 */
export async function spareHeld(
  open: PullSnapshot[],
  members: readonly { number: number }[],
  github: Reads,
  runUrl: string,
): Promise<PullSnapshot[]> {
  const batch = new Set(members.map(({ number }) => number));
  const { candidates } = await holdOnRedMain(open, github, runUrl);
  return open.map((pull, index) => (batch.has(pull.number) ? pull : (candidates[index] ?? pull)));
}
