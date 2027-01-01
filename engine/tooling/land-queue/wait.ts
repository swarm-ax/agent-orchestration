import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";

import { isSha } from "./git-ops.ts";
import { WaitDeadlineError, type GitHub } from "./github.ts";
import type { RestWindow } from "./rest-reads.ts";
import { DEFAULT_CONFIG } from "./types.ts";

export type WaitDeps = {
  github: Pick<GitHub, "pullStatusRest" | "failureCommentsRest" | "queuedAtRest">;
  out: (line: string) => void;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  graceMs?: number;
  notifyByService?: (pulls: readonly Status[]) => Promise<boolean>;
  starting?: (prs: readonly number[]) => Promise<void>;
  queued?: (pr: number, head: string) => Promise<void>;
  exited?: (
    pr: number,
    head: string,
    outcome: Exclude<Outcome, "timeout" | "watching">,
  ) => Promise<void>;
};

const QUEUE_LABELS = [DEFAULT_CONFIG.landLabel, DEFAULT_CONFIG.urgentLabel];
const EXIT_CODES = {
  merged: 0,
  watching: 0,
  ejected: 1,
  "head-changed": 3,
  withdrawn: 4,
  closed: 5,
  timeout: 8,
};
type Outcome = keyof typeof EXIT_CODES;
type Result = {
  outcome: Outcome;
  pr: number | null;
  head: string | null;
  mergeCommit?: string;
  reason?: string;
  jobUrl?: string;
  details?: string[];
  next?: string;
  expectedHead?: string;
  prs?: number[];
};
type Status = Awaited<ReturnType<GitHub["pullStatusRest"]>>;
type WaitWindow = RestWindow & { reserveMs: number };

const integer = (value: string) => (/^[1-9]\d*$/u.test(value) ? Number(value) : NaN);

function parseWait(args: readonly string[], usage: string) {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      head: { type: "string" },
      interval: { type: "string" },
      timeout: { type: "string" },
      json: { type: "boolean" },
      block: { type: "boolean" },
    },
  });
  const prs = [...new Set(positionals.map(integer))];
  const { head, json, block } = values;
  const interval = integer(values.interval ?? "30");
  const timeout = values.timeout === undefined ? Infinity : integer(values.timeout);
  if (
    prs.length === 0 ||
    prs.some((pr) => !Number.isSafeInteger(pr)) ||
    (head !== undefined && (prs.length !== 1 || !isSha(head))) ||
    !Number.isSafeInteger(interval) ||
    interval < 5 ||
    interval > 300 ||
    (values.timeout !== undefined && !Number.isSafeInteger(timeout))
  )
    throw new Error(usage);
  return { prs, head, json, block, interval, timeout };
}

const MAX_EJECTION_DETAILS = 5;

export function ejectionNext(
  pr: number,
  head: string | null,
  reason: string,
  jobUrl: string,
): string {
  const cli = `node engine/tooling/land-queue/cli.ts enqueue ${pr} --head`;
  const url = jobUrl.trim();
  const see = url === "" ? "" : ` (see ${url})`;
  if (/conflicts-with-batch/iu.test(reason))
    return `wait for the competing batch to land, resolve any conflicts with updated base, re-verify CI and review, then re-enqueue with ${cli} <new-head>`;
  if (/conflict|retarget/iu.test(reason))
    return `resolve conflicts against the base branch, re-verify CI and review, then re-enqueue with ${cli} <new-head>`;
  if (/unresolved-threads/iu.test(reason))
    return `resolve open review threads, then re-enqueue with ${cli} ${head}`;
  if (/hold-label/iu.test(reason))
    return `wait for the hold label to be removed, then re-enqueue with ${cli} ${head}`;
  if (/max-requeues/iu.test(reason))
    return `inspect previous failures${see}, push a new commit to reset the requeue limit, pass CI and review, then re-enqueue with ${cli} <new-head>`;
  const ancestor = /^(?:ancestor-ejected|waiting-for-base):#(\d+)$/iu.exec(reason)?.[1];
  if (ancestor !== undefined)
    return `resolve or land ancestor PR #${ancestor} first, then re-enqueue with ${cli} <head>`;
  if (/functional-defect|failed check|fail:/iu.test(reason)) {
    const inspect = url === "" ? "inspect the failed job" : `inspect ${url}`;
    return `${inspect}, fix the defect, pass CI and review, then re-enqueue with ${cli} <new-head>`;
  }
  return `fix ${reason}${see}, verify checks, then re-enqueue with ${cli} ${head}`;
}

function describe(result: Result): string {
  const { outcome, pr, head } = result;
  const base = `${outcome}: #${pr} head=${head}`;
  switch (outcome) {
    case "merged":
      return `${base} merge_commit=${result.mergeCommit}`;
    case "head-changed":
      return `head-changed: #${pr} expected=${result.expectedHead} actual=${head}`;
    case "ejected": {
      const details = (result.details ?? [])
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .slice(0, MAX_EJECTION_DETAILS)
        .map((line) => `detail: ${line}`);
      return [
        `${base} reason=${result.reason} job=${result.jobUrl}`,
        ...details,
        `next: ${result.next}`,
      ].join("\n");
    }
    case "watching":
      return `watching: ${result.prs?.map((number) => `#${number}`).join(", ")} queue-watch will notify this thread`;
    case "timeout":
      return `timeout: ${result.prs?.map((number) => `#${number}`).join(", ")}`;
    case "closed":
    case "withdrawn":
      return base;
  }
}

function pullResult(pull: Status, expectedHead: string | undefined): Result | undefined {
  const { number: pr, headSha: head, state, merged, mergeCommitSha, labels } = pull;
  if (expectedHead !== undefined && head !== expectedHead)
    return { outcome: "head-changed", pr, head, expectedHead };
  if (merged) return { outcome: "merged", pr, head, mergeCommit: mergeCommitSha };
  if (state === "CLOSED") return { outcome: "closed", pr, head };
  if (labels.some((label) => QUEUE_LABELS.includes(label.toLowerCase()))) return undefined;
  return { outcome: "withdrawn", pr, head };
}

async function ejection(github: WaitDeps["github"], { pr, head }: Result, window: RestWindow) {
  if (pr === null) return undefined;
  const queuedAt = await github.queuedAtRest(pr, window);
  const comments = await github.failureCommentsRest(pr, window);
  let latest = queuedAt;
  let failure: (typeof comments)[number] | undefined;
  for (const comment of comments) {
    const time = Date.parse(comment.createdAt);
    if (comment.pr === pr && comment.headSha === head && time >= latest) {
      latest = time;
      failure = comment;
    }
  }
  if (failure === undefined) return undefined;
  const { reason, jobUrl, details } = failure;
  const next = ejectionNext(pr, head, reason, jobUrl);
  return { outcome: "ejected", pr, head, reason, jobUrl, details, next } as const;
}

async function departure(
  { github, sleep = setTimeout, now = Date.now, graceMs = 3000, queued }: WaitDeps,
  pull: Status,
  expectedHead: string | undefined,
  window: WaitWindow,
): Promise<Result | undefined> {
  const result = pullResult(pull, expectedHead);
  if (result === undefined) await queued?.(pull.number, pull.headSha);
  if (result?.outcome !== "withdrawn") return result;
  const comment = await ejection(github, result, window);
  if (comment !== undefined) return comment;

  const available = window.deadline - now() - window.reserveMs;
  if (available <= 0) throw new WaitDeadlineError();
  const complete = available >= graceMs;
  const delay = Math.min(graceMs, available);
  if (delay > 0) await sleep(delay);
  const refreshed = await github.pullStatusRest(pull.number, window);
  const next = pullResult(refreshed, expectedHead);
  if (next === undefined) await queued?.(refreshed.number, refreshed.headSha);
  if (next?.outcome !== "withdrawn") return next;
  if (refreshed.headSha !== pull.headSha) return undefined;

  const confirmed = await ejection(github, next, window);
  if (confirmed !== undefined) return confirmed;
  if (!complete) throw new WaitDeadlineError();
  return next;
}

async function poll(
  deps: WaitDeps,
  prs: number[],
  head: string | undefined,
  window: WaitWindow,
  notifyByService: WaitDeps["notifyByService"],
): Promise<Result | undefined> {
  const pulls = await Promise.all(prs.map((pr) => deps.github.pullStatusRest(pr, window)));
  if (
    notifyByService !== undefined &&
    pulls.every((pull) => pullResult(pull, head) === undefined) &&
    (await notifyByService(pulls))
  )
    return { outcome: "watching", pr: null, head: null, prs };
  for (const pull of pulls) {
    const result = await departure(deps, pull, head, window);
    if (result !== undefined) return result;
  }
  return undefined;
}

export async function waitForQueue(
  args: readonly string[],
  deps: WaitDeps,
  usage: string,
): Promise<number> {
  const { prs, head, json, block, interval, timeout } = parseWait(args, usage);
  const { out, sleep = setTimeout, now = Date.now } = deps;
  const timeoutMs = timeout * 1000;
  const deadline = now() + timeoutMs;
  const reserveMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(2_000, Math.max(1, Math.floor(timeoutMs / 4)))
      : 0;
  const finish = async (result: Result) => {
    const payload =
      result.outcome === "watching" ? { outcome: result.outcome, prs: result.prs } : result;
    out(json === true ? JSON.stringify(payload) : describe(result));
    const about = result.expectedHead ?? result.head;
    if (
      result.pr !== null &&
      about !== null &&
      result.outcome !== "timeout" &&
      result.outcome !== "watching"
    )
      await deps.exited?.(result.pr, about, result.outcome);
    return EXIT_CODES[result.outcome];
  };
  const delays = [Math.min(15, interval), Math.min(22, interval), interval];
  const controller = new AbortController();
  const window = { deadline, reserveMs, signal: controller.signal };
  try {
    await deps.starting?.(prs);
    for (let tick = 0; ; tick++) {
      const notify = tick === 0 && block !== true ? deps.notifyByService : undefined;
      const result = await poll(deps, prs, head, window, notify);
      if (result !== undefined) return await finish(result);
      const available = deadline - now() - reserveMs;
      if (available <= 0) break;
      await sleep(Math.min((delays[tick] ?? interval) * 1000, available));
    }
  } catch (error) {
    if (!(error instanceof WaitDeadlineError)) throw error;
  } finally {
    controller.abort();
  }
  return finish({ outcome: "timeout", pr: null, head: null, prs });
}
