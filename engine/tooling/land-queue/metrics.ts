import { oneLine } from "./pr-checks.ts";
import type { MergedPullSnapshot, WorkflowJobSnapshot, WorkflowRunSnapshot } from "./rest-reads.ts";
import { isBackoffWakeTitle } from "./types.ts";

type MetricsInput = {
  nowMs: number;
  hours: number;
  runs: readonly WorkflowRunSnapshot[];
  jobsByRunId: ReadonlyMap<number, readonly WorkflowJobSnapshot[]>;
  mergedPulls: readonly MergedPullSnapshot[];
  truncated?: boolean;
};
type Batch = {
  bisect: boolean;
  red: boolean;
  startMs: number;
  endMs: number;
  failedJob: string | undefined;
  tailMs: number;
};
type QueueMetrics = {
  windowHours: number;
  windowStartIso: string;
  windowEndIso: string;
  truncated: boolean;
  runsScanned: number;
  idleRuns: number;
  cancelledOther: number;
  batches: Record<
    | "total"
    | "green"
    | "red"
    | "normalTotal"
    | "normalGreen"
    | "normalRed"
    | "bisectTotal"
    | "bisectGreen"
    | "bisectRed",
    number
  >;
  firstTryGreenRate: number | null;
  meanGreenMin: number | null;
  p50GreenMin: number | null;
  meanRedMin: number | null;
  p50RedMin: number | null;
  activeQueueHours: number;
  activeBatchWallMin: number;
  redBatchMin: number;
  bisectTotalMin: number;
  wastedQueueMin: number;
  wastedQueueTimePct: number | null;
  postFailureTailMin: number;
  prsLanded: number;
  prsPerActiveHour: number | null;
  prsPerWallHour: number;
  failedByJob: Record<string, number>;
};

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const BOOKKEEPING = new Set(["plan", "certify-and-land", "finalize"]);
const FAILED = new Set(["failure", "timed_out"]);
const RED = new Set([...FAILED, "action_required", "startup_failure"]);
const UNCLEAN = new Set([...RED, "cancelled"]);

const startOf = (run: WorkflowRunSnapshot) => Date.parse(run.runStartedAt ?? run.createdAt);

export function isMeasured(run: WorkflowRunSnapshot, startMs: number, nowMs: number): boolean {
  const started = startOf(run);
  return (
    !isBackoffWakeTitle(run.displayTitle) &&
    run.status === "completed" &&
    started >= startMs &&
    started <= nowMs
  );
}

const planFailed = (jobs: readonly WorkflowJobSnapshot[]) =>
  jobs.some((job) => job.name === "plan" && RED.has(job.conclusion ?? ""));
const executed = (jobs: readonly WorkflowJobSnapshot[]) =>
  jobs.filter((job) => job.conclusion !== "skipped" && job.startedAt !== null);
const validated = (jobs: readonly WorkflowJobSnapshot[]) =>
  executed(jobs).some((job) => job.name !== "plan");

function span(run: WorkflowRunSnapshot, jobs: readonly WorkflowJobSnapshot[]) {
  const starts = jobs.map((job) => Date.parse(job.startedAt ?? ""));
  const ends = jobs.map((job) => Date.parse(job.completedAt ?? ""));
  const timed = jobs.length > 0 && [...starts, ...ends].every(Number.isFinite);
  const startMs = timed ? Math.min(...starts) : startOf(run);
  const endMs = timed ? Math.max(...ends) : Date.parse(run.updatedAt);
  return { startMs, endMs: Math.max(startMs, endMs) };
}

function firstFailure(jobs: readonly WorkflowJobSnapshot[]): WorkflowJobSnapshot | undefined {
  const failed = jobs.filter((job) => FAILED.has(job.conclusion ?? ""));
  const concrete = failed.filter((job) => !BOOKKEEPING.has(job.name));
  const ended = (job: WorkflowJobSnapshot) => Date.parse(job.completedAt ?? "") || Infinity;
  return (concrete.length > 0 ? concrete : failed).toSorted(
    (a, b) => ended(a) - ended(b) || a.name.localeCompare(b.name, "en"),
  )[0];
}

function isRed(run: WorkflowRunSnapshot, jobs: readonly WorkflowJobSnapshot[]) {
  const checks = jobs.filter((job) => !BOOKKEEPING.has(job.name));
  const concluded = (set: ReadonlySet<string>) => checks.some((j) => set.has(j.conclusion ?? ""));
  if (RED.has(run.conclusion ?? "") || planFailed(jobs)) return true;
  if (run.conclusion === "cancelled" && concluded(FAILED)) return true;
  return run.conclusion === "success" && !concluded(UNCLEAN) ? false : undefined;
}

function toBatch(
  run: WorkflowRunSnapshot,
  jobs: readonly WorkflowJobSnapshot[],
  red: boolean,
): Batch {
  const { startMs, endMs } = span(run, executed(jobs));
  const failure = red ? firstFailure(jobs) : undefined;
  const failedAt = Date.parse(failure?.completedAt ?? "");
  const unstarted = planFailed(jobs) ? "plan" : "workflow";
  const blamed = failure?.name ?? (red && !validated(jobs) ? unstarted : undefined);
  return {
    bisect: /-(?:L|R)$/u.test(run.displayTitle),
    red,
    startMs,
    endMs,
    failedJob: blamed?.replace(/ \(\d+\/\d+\)$/u, ""),
    tailMs: Number.isFinite(failedAt) ? Math.max(0, endMs - failedAt) : 0,
  };
}

const round = (value: number) => Math.round(value * 100) / 100;
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const ratio = (part: number, whole: number) => (whole > 0 ? part / whole : null);
const minutes = ({ startMs, endMs }: Batch) => (endMs - startMs) / MINUTE_MS;

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : round(sum(values) / values.length);
}
function median(values: readonly number[]): number | null {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.slice((sorted.length - 1) >> 1, (sorted.length >> 1) + 1);
  return mean(middle);
}

function coveredMs(batches: readonly Batch[]): number {
  let covered = 0;
  let reached = -Infinity;
  for (const { startMs, endMs } of batches.toSorted((a, b) => a.startMs - b.startMs)) {
    covered += Math.max(0, endMs - Math.max(startMs, reached));
    reached = Math.max(reached, endMs);
  }
  return covered;
}

function countFailures(batches: readonly Batch[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const { failedJob } of batches)
    if (failedJob !== undefined) counts.set(failedJob, (counts.get(failedJob) ?? 0) + 1);
  return Object.fromEntries(
    [...counts].toSorted(([a, x], [b, y]) => y - x || a.localeCompare(b, "en")),
  );
}

export function computeQueueMetrics(input: MetricsInput): QueueMetrics {
  const { nowMs, hours, runs, jobsByRunId, mergedPulls } = input;
  const startMs = nowMs - hours * HOUR_MS;
  const scanned = runs.filter(
    (run) =>
      isMeasured(run, startMs, nowMs) &&
      // Every batch also lists the wake job, as skipped.
      jobsByRunId
        .get(run.id)
        ?.some((job) => job.name === "wake-after-backoff" && job.conclusion !== "skipped") !== true,
  );
  const batches: Batch[] = [];
  let idleRuns = 0;
  let cancelledOther = 0;
  for (const run of scanned) {
    const jobs = jobsByRunId.get(run.id) ?? [];
    if (!RED.has(run.conclusion ?? "") && !planFailed(jobs) && !validated(jobs)) {
      idleRuns += 1;
      continue;
    }
    const red = isRed(run, jobs);
    if (red === undefined) cancelledOther += 1;
    else batches.push(toBatch(run, jobs, red));
  }
  const green = batches.filter((b) => !b.red);
  const red = batches.filter((b) => b.red);
  const normal = batches.filter((b) => !b.bisect);
  const bisect = batches.filter((b) => b.bisect);
  const normalGreen = normal.filter((b) => !b.red).length;
  const bisectGreen = bisect.filter((b) => !b.red).length;
  const wallMin = sum(batches.map(minutes));
  const redMin = sum(red.map(minutes));
  const activeHours = coveredMs(batches) / HOUR_MS;
  const prsLanded = mergedPulls.filter((pull) => {
    const mergedAt = Date.parse(pull.mergedAt);
    return mergedAt >= startMs && mergedAt <= nowMs;
  }).length;
  return {
    windowHours: hours,
    windowStartIso: new Date(startMs).toISOString(),
    windowEndIso: new Date(nowMs).toISOString(),
    truncated: input.truncated ?? false,
    runsScanned: scanned.length,
    idleRuns,
    cancelledOther,
    batches: {
      total: batches.length,
      green: green.length,
      red: red.length,
      normalTotal: normal.length,
      normalGreen,
      normalRed: normal.length - normalGreen,
      bisectTotal: bisect.length,
      bisectGreen,
      bisectRed: bisect.length - bisectGreen,
    },
    firstTryGreenRate: ratio(normalGreen, normal.length),
    meanGreenMin: mean(green.map(minutes)),
    p50GreenMin: median(green.map(minutes)),
    meanRedMin: mean(red.map(minutes)),
    p50RedMin: median(red.map(minutes)),
    activeQueueHours: round(activeHours),
    activeBatchWallMin: round(wallMin),
    redBatchMin: round(redMin),
    bisectTotalMin: round(sum(bisect.map(minutes))),
    wastedQueueMin: round(redMin),
    wastedQueueTimePct: ratio(redMin, wallMin),
    postFailureTailMin: round(sum(red.map((b) => b.tailMs)) / MINUTE_MS),
    prsLanded,
    prsPerActiveHour: ratio(prsLanded, activeHours),
    prsPerWallHour: prsLanded / hours,
    failedByJob: countFailures(red),
  };
}

const TOP_JOBS = 8;
const shown = (value: number | null) => (value === null ? "-" : String(round(value)));
const percent = (value: number | null) => (value === null ? "-" : `${Math.round(value * 100)}%`);

export function formatQueueMetrics(m: QueueMetrics): string {
  const b = m.batches;
  const jobs = Object.entries(m.failedByJob);
  const rest = jobs.length - TOP_JOBS;
  return [
    `window: ${m.windowHours}h ${m.windowStartIso}..${m.windowEndIso} runs=${m.runsScanned} idle=${m.idleRuns} cancelled_other=${m.cancelledOther}`,
    ...(m.truncated
      ? ["warning: workflow runs were truncated by API limits; rates may be skewed"]
      : []),
    `batches: normal_green=${b.normalGreen}/${b.normalTotal} first_try_green_rate=${percent(m.firstTryGreenRate)} bisect_green=${b.bisectGreen}/${b.bisectTotal}`,
    `duration_min: green mean=${shown(m.meanGreenMin)} p50=${shown(m.p50GreenMin)} red mean=${shown(m.meanRedMin)} p50=${shown(m.p50RedMin)}`,
    `wasted: red_batch_min=${m.redBatchMin} bisect_min=${m.bisectTotalMin} wasted_pct=${percent(m.wastedQueueTimePct)} post_failure_tail_min=${m.postFailureTailMin}`,
    `throughput: prs_landed=${m.prsLanded} active_h=${m.activeQueueHours} prs/active_h=${shown(m.prsPerActiveHour)} prs/wall_h=${shown(m.prsPerWallHour)}`,
    `failed_by_job:${jobs.length === 0 ? " none" : ""}`,
    ...jobs
      .slice(0, TOP_JOBS)
      .map(([name, count]) => `  ${oneLine(name)}: ${count} (${percent(ratio(count, b.red))})`),
    ...(rest > 0 ? [`  (+${rest} more; see --json)`] : []),
  ].join("\n");
}
