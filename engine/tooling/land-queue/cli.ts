import { parseArgs } from "node:util";

import { admit, withAncestors } from "./admission.ts";
import { git, isSha, redact } from "./git-ops.ts";
import { ghToken, createGitHub, type GitHub } from "./github.ts";
import { computeQueueMetrics, formatQueueMetrics, isMeasured } from "./metrics.ts";
import {
  DEFAULT_REQUIRED_PR_CHECKS,
  evaluatePrChecks,
  formatPrChecksPendingNote,
  formatPrChecksRejection,
} from "./pr-checks.ts";
import { reviewGate, type GateOptions } from "./review-gate.ts";
import { readWal, type ActiveWal, type ProbeSlot, type QueueWal } from "./state.ts";
import { DEFAULT_CONFIG, type PullSnapshot } from "./types.ts";
import { changeAroundWake, watchedWait, type WatchedWaitDeps } from "./watch-hooks.ts";

export type CliDeps = Omit<WatchedWaitDeps, "github"> & {
  github: Pick<
    GitHub,
    | "pullRest"
    | "pullStatusRest"
    | "failureCommentsRest"
    | "openPullsRest"
    | "overlapPulls"
    | "unresolvedThreadCount"
    | "queuedAtRest"
    | "postStatus"
    | "setBody"
    | "addLabel"
    | "removeLabel"
    | "wakeWorkflow"
    | "checkRunsRest"
    | "workflowRunsRest"
    | "runJobsRest"
    | "mergedPullsSinceRest"
  >;
  overlapDir?: string;
  runCheck?: Parameters<typeof reviewGate>[3];
  readState?: (() => QueueWal | null) | undefined;
  requiredPrChecks?: readonly string[] | undefined;
};
const USAGE =
  "usage: enqueue <pr> --head <sha> [--risk low|medium|high] [--ref <ref>] [--plan-ref <slug>] [--repo-name <name>] [--repo-dir <dir>] [--mechanical-release] [--urgent] | overlap <pr> --head <sha> | withdraw <pr> | status [--json] | metrics [--hours <n>] [--json] | wait <pr>... [--head <sha>] [--interval <sec>] [--timeout <sec>] [--json]\n" +
  "wait exit codes: merged=0 ejected=1 error=2 head-changed=3 withdrawn=4 closed=5 timeout=8";
type RestPull = Pick<PullSnapshot, "number" | "headSha" | "labels">;
const WORKFLOW = "land-queue.yml";
const MAX_HOURS = 168;
const JOB_READS = 6;
const { landLabel: LAND, urgentLabel: URGENT, defaultBranch } = DEFAULT_CONFIG;
const queueLabels = ({ labels }: RestPull) =>
  labels.filter((name) => [LAND, URGENT].includes(name.toLowerCase()));
const isUrgent = ({ labels }: RestPull) => labels.some((l) => l.toLowerCase() === URGENT);
const since = ({ queuedAt }: PullSnapshot) => (Number.isNaN(queuedAt) ? Infinity : queuedAt);
export function resolveToken(env: NodeJS.ProcessEnv, fallback: () => string = ghToken): string {
  const set = [env["GH_TOKEN"], env["GITHUB_TOKEN"]].find((v) => v !== undefined && v !== "");
  const token = set ?? fallback().trim();
  if (token === "") throw new Error("set GH_TOKEN or GITHUB_TOKEN, or run gh auth login");
  return token;
}
const SLUG = /^\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u;
export function parseGitHubRepo(url: string): string {
  const web = URL.parse(url);
  const ours = web?.hostname.toLowerCase() === "github.com" && !/[?#]/u.test(url);
  const path = ours && /^(?:https?|ssh):$/u.test(web.protocol) ? web.pathname : "";
  const scp = /^git@github\.com:([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u.exec(url)?.[1];
  return scp ?? SLUG.exec(path)?.[1] ?? "";
}
const requeues = ({ number, headSha }: RestPull, wal?: QueueWal | null) =>
  wal?.requeueCounts[`${number}:${headSha}`] ?? 0;
async function wake(
  { github, repo, out }: CliDeps,
  needed = () => Promise.resolve(true),
): Promise<number> {
  try {
    if ((await needed()) && (await github.wakeWorkflow(WORKFLOW, defaultBranch)) === "dispatched")
      out(`dispatched: ${WORKFLOW} ref=${defaultBranch}`);
    return 0;
  } catch (error) {
    const retry = `gh workflow run ${WORKFLOW} --repo ${repo} --ref ${defaultBranch}`;
    out(`error: queue not woken; action: ${retry} (${redact(String(error))})`);
    return 1;
  }
}
const isIdle = (wal: QueueWal | null | undefined) =>
  (wal ?? null) === null || wal?.batchId === null;
const describe = (batch: ActiveWal | ProbeSlot) => {
  const lane = "lane" in batch ? ` lane=${batch.lane}` : "";
  const pulls = batch.pulls.flatMap((p) => (p.external ? [] : [`#${p.number}`])).join();
  return `${batch.batchId}${lane} base=${batch.baseSha} candidate=${batch.candidateSha} run=${batch.validationRunId ?? "-"} pulls=${pulls}`;
};
const othersIdle = async ({ github, readState }: CliDeps, number: number) =>
  isIdle(readState?.()) &&
  (await github.openPullsRest()).some((o) => o.number !== number && queueLabels(o).length > 0);
type Fresh = Awaited<ReturnType<CliDeps["github"]["pullRest"]>>;
/** Why this pull may not be enqueued now, printed to `out`; otherwise its pending checks. */
async function eligible(
  deps: CliDeps,
  pull: Fresh,
  body: string,
  label: string,
): Promise<ReturnType<typeof evaluatePrChecks> | undefined> {
  const { github, readState, out } = deps;
  const { number: n, headSha: head } = pull;
  const candidate = { ...pull, body, labels: [...pull.labels, label] };
  const open = pull.baseRef === defaultBranch ? [] : await github.openPullsRest();
  const others = open.filter((other) => other.number !== n);
  const wal = readState?.();
  const stack: PullSnapshot[] = await Promise.all(
    withAncestors([candidate], [...others, candidate]).map(async (item) => ({
      ...item,
      unresolvedThreadCount: await github.unresolvedThreadCount(item.number),
      requeueCount: requeues(item, wal),
      queuedAt: NaN,
    })),
  );
  const reason = admit(stack).ejected.find((item) => item.number === n)?.reason;
  if (reason !== undefined) {
    out(`rejected: #${n} ${reason}`);
    return undefined;
  }
  const required = deps.requiredPrChecks ?? DEFAULT_REQUIRED_PR_CHECKS;
  const checks = evaluatePrChecks(await github.checkRunsRest(head), required);
  if (checks.status !== "failed") return checks;
  for (const line of formatPrChecksRejection(n, head, deps.repo, checks.failed)) out(line);
  return undefined;
}
const landBody = (body: string, head: string) => {
  const rest = body.replaceAll(/<!--\s*ao-land-head\b(?:(?!<!--)[\s\S])*?-->/gu, "").trimEnd();
  return `${rest}${rest ? "\n\n" : ""}<!-- ao-land-head: ${head} -->`;
};
/** A change in any of these stops a publish that was decided before it. */
const intent = (pull: Fresh) =>
  JSON.stringify([pull.headSha, pull.baseRef, pull.baseSha, queueLabels(pull).toSorted()]);
const shellWord = (value: string) =>
  /^[\w./:-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
/** A busy review ledger says how to run the same enqueue again. */
function gateOrRetry<T>(gate: () => T, retry: string): T {
  try {
    return gate();
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code !== "ETIMEDOUT" && !/lock (?:stayed )?busy/u.test(message)) throw error;
    throw new Error(`${message}; the review ledger is busy; action: ${retry}`, { cause: error });
  }
}
async function enqueue(
  deps: CliDeps,
  n: number,
  head: string,
  label: string,
  options: GateOptions,
  retry: string,
) {
  const { github, readState, out } = deps;
  const first = await github.pullRest(n);
  if (first.headSha !== head) {
    out(`rejected: #${n} land-head-mismatch`);
    return 1;
  }
  if ((await eligible(deps, first, landBody(first.body, head), label)) === undefined) return 1;
  const { checkUniqueMergeBase } = await import("./merge-base-check.ts");
  const mb = checkUniqueMergeBase(options["repo-dir"] ?? ".", first, deps.env);
  if (mb.status === "skipped") {
    console.error(`warning: #${n} merge-base pre-check skipped (${mb.reason})`);
  } else if (mb.status === "refused") {
    for (const line of mb.lines) out(line);
    return 1;
  }
  const wal = readState?.();
  const gate = gateOrRetry(() => reviewGate(deps.repo, first, options, deps.runCheck), retry);
  // land-check can wait many minutes for the review ledger: decide again on what is there now.
  const changed = (pull: Fresh) => {
    if (intent(pull) === intent(first)) return false;
    out(`rejected: #${n} changed-during-review-gate; action: ${retry}`);
    return true;
  };
  const current = await github.pullRest(n);
  if (changed(current)) return 1;
  const checks = await eligible(deps, current, landBody(current.body, head), label);
  if (checks === undefined) return 1;
  // Eligibility takes several reads, so the published body comes from the last one.
  const pull = await github.pullRest(n);
  if (changed(pull)) return 1;
  const body = landBody(pull.body, head);
  await github.postStatus(head, gate);
  if (body !== pull.body) await github.setBody(n, body);
  for (const other of queueLabels(pull).filter((name) => name.toLowerCase() !== label))
    await github.removeLabel(n, other);
  await github.addLabel(n, label);
  out(`enqueued: #${n} head=${head} label=${label}`);
  if (checks.status === "pending") out(formatPrChecksPendingNote(n, checks.pending));
  const { result: code, delivering } = await changeAroundWake(
    deps,
    n,
    { kind: "enqueue", head },
    () => wake(deps),
  );
  if (code === 0 && !delivering)
    out(
      `next: run in background: node engine/tooling/land-queue/cli.ts wait ${n} --head ${head} (stop watching #${n} in other PR-watch tools)`,
    );
  await (await import("./overlap.ts")).warnOverlap(n, head, deps, () => wal);
  return code;
}
async function status({ github, readState, out }: CliDeps, json: boolean) {
  const wal = readState?.();
  const open = await github.openPullsRest();
  const labelled = open.filter((pull) => queueLabels(pull).length > 0);
  const pulls: PullSnapshot[] = await Promise.all(
    withAncestors(labelled, open).map(async (pull) => ({
      ...pull,
      unresolvedThreadCount: await github.unresolvedThreadCount(pull.number).catch(() => NaN),
      requeueCount: requeues(pull, wal),
      queuedAt: labelled.includes(pull) ? await github.queuedAtRest(pull.number) : NaN,
    })),
  );
  const { waiting, ejected } = admit(pulls);
  const reasons = new Map([...waiting, ...ejected].map((item) => [item.number, item.reason]));
  const stateOf = ({ number, unresolvedThreadCount }: PullSnapshot) => {
    const reason = reasons.get(number) ?? "ready";
    const unverified = reason === "unresolved-threads" && Number.isNaN(unresolvedThreadCount);
    return unverified ? "unverified-threads" : reason;
  };
  const rank = (pull: PullSnapshot) => (isUrgent(pull) ? 0 : 1);
  const queued = pulls
    .filter((pull) => queueLabels(pull).length > 0)
    .toSorted((a, b) => rank(a) - rank(b) || since(a) - since(b) || a.number - b.number)
    .map((pull) => ({
      number: pull.number,
      head: pull.headSha,
      base: pull.baseRef,
      priority: isUrgent(pull) ? "urgent" : "normal",
      state: stateOf(pull),
    }));
  const batch = wal && wal.batchId !== null ? wal : null;
  if (json) {
    out(JSON.stringify({ active: wal === undefined ? "unknown" : batch, queued }));
    return 0;
  }
  const none = wal === undefined ? "unknown" : "none";
  if (batch === null) out(`active: ${none}`);
  else
    for (const item of batch.version === 2 ? batch.probes : [batch])
      out(`active: ${describe(item)}`);
  out(`queued: ${queued.length}`);
  for (const q of queued) out(`#${q.number} ${q.priority} base=${q.base} ${q.state}`);
  return 0;
}
async function metrics(argv: readonly string[], { github, now = Date.now, out }: CliDeps) {
  const { values } = parseArgs({
    args: [...argv],
    options: { hours: { type: "string" }, json: { type: "boolean" } },
  });
  const hours = Number(values.hours ?? 24);
  if (!(hours > 0 && hours <= MAX_HOURS))
    throw new Error(`--hours must be a number above 0 and at most ${MAX_HOURS}; ${USAGE}`);
  const nowMs = now();
  const startMs = nowMs - hours * 3_600_000;
  const sinceIso = new Date(startMs).toISOString();
  const [{ runs, truncated }, mergedPulls] = await Promise.all([
    github.workflowRunsRest(WORKFLOW, sinceIso, new Date(nowMs).toISOString()),
    github.mergedPullsSinceRest(sinceIso, defaultBranch),
  ]);
  const jobsByRunId = new Map<number, Awaited<ReturnType<GitHub["runJobsRest"]>>>();
  const pending = runs.filter(
    (run) => isMeasured(run, startMs, nowMs) && run.conclusion !== "skipped",
  );
  const read = async () => {
    for (let run = pending.pop(); run !== undefined; run = pending.pop())
      jobsByRunId.set(
        run.id,
        await github.runJobsRest(run.id).catch((error: unknown) => {
          pending.length = 0;
          throw error;
        }),
      );
  };
  await Promise.all(Array.from({ length: JOB_READS }, read));
  const found = computeQueueMetrics({
    nowMs,
    hours,
    runs,
    jobsByRunId,
    mergedPulls,
    truncated,
  });
  out(values.json === true ? JSON.stringify(found) : formatQueueMetrics(found));
  return 0;
}
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  if (argv[0] === "overlap") return (await import("./overlap.ts")).runOverlap(argv.slice(1), deps);
  if (argv[0] === "wait") return watchedWait(argv.slice(1), deps, USAGE);
  if (argv[0] === "metrics") return metrics(argv.slice(1), deps);
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      risk: { type: "string" },
      ref: { type: "string" },
      "plan-ref": { type: "string" },
      "repo-name": { type: "string" },
      "repo-dir": { type: "string" },
      "mechanical-release": { type: "boolean" },
      head: { type: "string" },
      urgent: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const [command, pr = "", ...extra] = positionals;
  const flags = Object.keys(values).join();
  if (command === "status" && pr === "" && ["", "json"].includes(flags))
    return status(deps, values.json === true);
  const number = /^[1-9]\d*$/u.test(pr) && extra.length === 0 ? Number(pr) : undefined;
  const { head = "", urgent, json } = values;
  if (number !== undefined && command === "enqueue" && isSha(head) && json !== true)
    return enqueue(
      deps,
      number,
      head,
      urgent === true ? URGENT : LAND,
      values,
      `retry node engine/tooling/land-queue/cli.ts ${argv.map(shellWord).join(" ")}`,
    );
  if (number !== undefined && command === "withdraw" && flags === "") {
    for (const label of queueLabels(await deps.github.pullRest(number)))
      await deps.github.removeLabel(number, label);
    deps.out(`withdrawn: #${number}`);
    const { result } = await changeAroundWake(deps, number, { kind: "withdraw" }, () =>
      wake(deps, () => othersIdle(deps, number)),
    );
    return result;
  }
  throw new Error(USAGE);
}
if (import.meta.main) {
  try {
    const token = resolveToken(process.env);
    const url = git(process.cwd(), ["ls-remote", "--get-url", "origin"]);
    const repo = process.env["GITHUB_REPOSITORY"] ?? parseGitHubRepo(url);
    if (repo === "") throw new Error("set GITHUB_REPOSITORY or run inside a GitHub clone");
    process.exitCode = await runCli(process.argv.slice(2), {
      github: createGitHub({ repo, token }),
      env: process.env,
      repo,
      readState: url === "origin" ? undefined : () => readWal(process.cwd(), "origin").wal,
      out: (line) => console.log(line),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message.startsWith("error: ") ? message : `error: ${message}`);
    process.exitCode = 2;
  }
}
