import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";

import { isSha } from "./git-ops.ts";
import type { GitHub } from "./github.ts";
import { DEFAULT_CONFIG } from "./types.ts";

export type WaitDeps = {
  github: Pick<GitHub, "pullStatusRest" | "failureCommentsRest">;
  out: (line: string) => void;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  graceMs?: number;
};

const QUEUE_LABELS = [DEFAULT_CONFIG.landLabel, DEFAULT_CONFIG.urgentLabel];
const EXIT_CODES = {
  merged: 0,
  ejected: 1,
  closed: 2,
  "head-changed": 3,
  withdrawn: 4,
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
  expectedHead?: string;
  prs?: number[];
};
type Status = Awaited<ReturnType<GitHub["pullStatusRest"]>>;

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
    },
  });
  const prs = [...new Set(positionals.map(integer))];
  const { head, json } = values;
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
  return { prs, head, json, interval, timeout };
}

function describe(result: Result): string {
  const { outcome, pr, head } = result;
  const base = `${outcome}: #${pr} head=${head}`;
  switch (outcome) {
    case "merged":
      return `${base} merge_commit=${result.mergeCommit}`;
    case "head-changed":
      return `head-changed: #${pr} expected=${result.expectedHead} actual=${head}`;
    case "ejected":
      return `${base} reason=${result.reason} job=${result.jobUrl}`;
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

async function departure(
  { github, sleep = setTimeout, graceMs = 3000 }: WaitDeps,
  pull: Status,
  expectedHead: string | undefined,
  remaining: () => number,
): Promise<Result | undefined> {
  const result = pullResult(pull, expectedHead);
  if (result?.outcome !== "withdrawn") return result;
  const { number, headSha } = pull;
  const failure = async () =>
    (await github.failureCommentsRest(number)).findLast(
      (c) => c.pr === number && c.headSha === headSha,
    );
  let comment = await failure();
  const delay = Math.min(graceMs, remaining());
  if (comment === undefined && delay > 0) {
    await sleep(delay);
    comment = await failure();
  }
  if (comment === undefined) return result;
  const { reason, jobUrl, details } = comment;
  return { ...result, outcome: "ejected", reason, jobUrl, details };
}

export async function waitForQueue(
  args: readonly string[],
  deps: WaitDeps,
  usage: string,
): Promise<number> {
  const { prs, head, json, interval, timeout } = parseWait(args, usage);
  const { github, out, sleep = setTimeout, now = Date.now } = deps;
  const deadline = now() + timeout * 1000;
  const remaining = () => deadline - now();
  const finish = (result: Result) => {
    out(json === true ? JSON.stringify(result) : describe(result));
    return EXIT_CODES[result.outcome];
  };
  const delays = [Math.min(15, interval), Math.min(22, interval), interval];
  for (let tick = 0; tick === 0 || remaining() > 0; tick++) {
    const pulls = await Promise.all(prs.map((pr) => github.pullStatusRest(pr)));
    for (const pull of pulls) {
      const result = await departure(deps, pull, head, remaining);
      if (result !== undefined) return finish(result);
    }
    const delay = Math.min((delays[tick] ?? interval) * 1000, remaining());
    if (delay > 0) await sleep(delay);
  }
  return finish({ outcome: "timeout", pr: null, head: null, prs });
}
