import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export type ReuseDecision = {
  readonly verified: boolean;
  readonly rulesVerified: boolean;
  readonly reason: string;
  readonly waitedMs: number;
  readonly matchedRunId?: number;
};

export type ReuseDeps = {
  readonly readFile: (filePath: string) => string;
  readonly gitParents: () => string[];
  readonly ghApi: (endpoint: string) => unknown;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly maxWaitMs?: number;
  readonly pollIntervalMs?: number;
};

type Step = { name: string; status: string; conclusion: string | null };
type Job = Step & { headSha: string; steps: readonly Step[] };
type Run = { id: number; status: string; conclusion: string | null; runAttempt: number };
type Verdict =
  | { kind: "stale" }
  | { kind: "metadata_only"; rulesFailed: boolean }
  | { kind: "full_verified"; runId: number; rulesVerified: boolean }
  | { kind: "full_unverified" | "doubt"; reason: string };

const WF = ".github/workflows/validate.yml";
const SHA_RE = /^[0-9a-f]{40}$/u;
const STAMP_RE = /^Workflow hash ([0-9a-f]{64}) base ([0-9a-f]{40})$/u;
const SHARD_RE = /^unit \(([1-9]\d*)\/([1-9]\d*)\)$/u;
const ACTIVE = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
const EDIT_KEYS = new Set(["title", "body"]);
const KNOWN = new Set([
  "Cancel runs of older heads",
  "Python 3.10 compatibility",
  "edited-metadata",
  "Repository rules check",
  "validate",
  "Select unit shards",
  "Gate fuzz",
]);

export function hashWorkflowContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

const rec = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const pos = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : undefined);
const sha = (v: unknown) => (typeof v === "string" && SHA_RE.test(v) ? v : undefined);
const concl = (v: unknown) => (v === null || typeof v === "string" ? v : undefined);
const okJob = (j: Job | undefined, c = "success") =>
  j?.status === "completed" && j.conclusion === c;
const isUnit = (n: string) => n === "unit" || n.startsWith("unit (");
const fail = (reason: string, waitedMs = 0): ReuseDecision => ({
  verified: false,
  rulesVerified: false,
  reason,
  waitedMs,
});
const uniq = (jobs: readonly Job[], name: string) => {
  const m = jobs.filter((j) => j.name === name);
  return m.length === 1 ? m[0] : undefined;
};

const isEligible = (ev: Record<string, unknown>) => {
  if (ev.action === "ready_for_review") return true;
  const keys = ev.action === "edited" ? Object.keys(rec(ev.changes) ?? {}) : [];
  return keys.length > 0 && keys.every((k) => EDIT_KEYS.has(k));
};

function parsePr(ev: Record<string, unknown>, repo: string) {
  const pr = isEligible(ev) ? rec(ev.pull_request) : undefined;
  const [head, base] = [rec(pr?.head), rec(pr?.base)];
  const bRepo = rec(base?.repo);
  const meta = {
    prNumber: pos(pr?.number),
    headSha: sha(head?.sha),
    headRepoId: pos(rec(head?.repo)?.id),
    baseSha: sha(base?.sha),
    baseRef: str(base?.ref),
    baseRepoId: pos(bRepo?.id),
  };
  return bRepo?.full_name === repo && Object.values(meta).every((v) => v !== undefined)
    ? (meta as { [K in keyof typeof meta]: Exclude<(typeof meta)[K], undefined> })
    : undefined;
}

function parseContext(env: Readonly<Record<string, string | undefined>>, deps: ReuseDeps) {
  const repo = str(env.GITHUB_REPOSITORY);
  const idStr = str(env.GITHUB_RUN_ID);
  const ownRunId = Number(idStr);
  const checkoutSha = sha(env.GITHUB_SHA);
  const eventPath = str(env.GITHUB_EVENT_PATH);
  if (
    env.GITHUB_EVENT_NAME !== "pull_request" ||
    repo === undefined ||
    !/^[\w.-]+\/[\w.-]+$/u.test(repo) ||
    idStr === undefined ||
    !/^[1-9]\d*$/u.test(idStr) ||
    !Number.isSafeInteger(ownRunId) ||
    checkoutSha === undefined ||
    eventPath === undefined
  )
    return "invalid workflow env";
  const parsed = rec(JSON.parse(deps.readFile(eventPath)) as unknown);
  const meta = parsed ? parsePr(parsed, repo) : undefined;
  const parents = meta ? deps.gitParents() : [];
  const diffBase = sha(parents[1]);
  if (
    !meta ||
    parents.length !== 3 ||
    parents[0] !== checkoutSha ||
    diffBase === undefined ||
    parents[2] !== meta.headSha
  )
    return "ineligible event or unverified merge commit";
  return {
    repo,
    ownRunId,
    ...meta,
    diffBase,
    workflowHash: hashWorkflowContent(deps.readFile(WF)),
  };
}
type PrContext = Exclude<ReturnType<typeof parseContext>, string>;

function runBelongs(item: Record<string, unknown>, ctx: PrContext): boolean {
  const matchPr = (e: unknown) => {
    const r = rec(e);
    const [h, b] = [rec(r?.head), rec(r?.base)];
    return (
      r?.number === ctx.prNumber &&
      h?.sha === ctx.headSha &&
      rec(h.repo)?.id === ctx.headRepoId &&
      b?.sha === ctx.baseSha &&
      b.ref === ctx.baseRef &&
      rec(b.repo)?.id === ctx.baseRepoId
    );
  };
  return (
    item.event === "pull_request" &&
    item.path === WF &&
    rec(item.repository)?.full_name === ctx.repo &&
    item.head_sha === ctx.headSha &&
    rec(item.head_repository)?.id === ctx.headRepoId &&
    Array.isArray(item.pull_requests) &&
    item.pull_requests.some(matchPr)
  );
}

function parseMatchingRuns(response: unknown, ctx: PrContext): Run[] | undefined {
  const res = rec(response);
  const list = Array.isArray(res?.workflow_runs) ? res.workflow_runs : undefined;
  if (!list || res?.total_count !== list.length) return undefined;
  const matched: Run[] = [];
  for (const raw of list) {
    const item = rec(raw);
    if (!item) return undefined;
    const id = pos(item.id);
    if (id === undefined || id === ctx.ownRunId || !runBelongs(item, ctx)) continue;
    const [status, runAttempt, conclusion] = [
      str(item.status),
      pos(item.run_attempt),
      concl(item.conclusion),
    ];
    if (status === undefined || runAttempt === undefined || conclusion === undefined)
      return undefined;
    matched.push({ id, status, conclusion, runAttempt });
  }
  return matched;
}

function parseStep(raw: unknown): Step | undefined {
  const r = rec(raw);
  const [name, status, conclusion] = [str(r?.name), str(r?.status), concl(r?.conclusion)];
  return name !== undefined && status !== undefined && conclusion !== undefined
    ? { name, status, conclusion }
    : undefined;
}

function parseJob(raw: unknown, headSha: string): Job | undefined {
  const r = rec(raw);
  const base = parseStep(r);
  const rawSteps =
    r?.steps === undefined ? [] : Array.isArray(r.steps) ? r.steps.map(parseStep) : undefined;
  if (
    !base ||
    sha(r?.head_sha) !== headSha ||
    !rawSteps ||
    !rawSteps.every((s): s is Step => s !== undefined)
  )
    return undefined;
  return { ...base, headSha, steps: rawSteps };
}

function fetchRunJobs(runId: number, ctx: PrContext, deps: ReuseDeps): Job[] | undefined {
  const collected: Job[] = [];
  let expected: number | undefined;
  for (let page = 1; page <= 3; page += 1) {
    const res = rec(
      deps.ghApi(
        `repos/${ctx.repo}/actions/runs/${runId}/attempts/1/jobs?per_page=100${page === 1 ? "" : `&page=${page}`}`,
      ),
    );
    const jobs = Array.isArray(res?.jobs) ? res.jobs : undefined;
    const total = res?.total_count;
    if (!jobs || typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
      return undefined;
    if (expected !== undefined && expected !== total) return undefined;
    expected = total;
    for (const raw of jobs) {
      const parsed = parseJob(raw, ctx.headSha);
      if (!parsed) return undefined;
      collected.push(parsed);
    }
    if (collected.length >= expected) break;
  }
  return collected.length === expected ? collected : undefined;
}

function verifyStamp(sel: Job, ctx: PrContext): "match" | "stale" | "invalid" {
  const stamps = sel.steps.filter((s) => STAMP_RE.test(s.name));
  if (stamps.length === 0) return "stale";
  const stamp = stamps.length === 1 ? stamps[0] : undefined;
  if (stamp?.status !== "completed" || stamp.conclusion !== "success") return "invalid";
  const m = STAMP_RE.exec(stamp.name);
  return m?.[1] === ctx.workflowHash && m[2] === ctx.diffBase ? "match" : "stale";
}

function verifyUnitJobs(
  jobs: readonly Job[],
  runConcl: string | null,
  val: Job | undefined,
): boolean {
  const shards: { index: number; count: number; job: Job }[] = [];
  const other: Job[] = [];
  for (const job of jobs.filter((j) => isUnit(j.name))) {
    const m = SHARD_RE.exec(job.name);
    if (m) shards.push({ index: Number(m[1]), count: Number(m[2]), job });
    else other.push(job);
  }
  if (shards.length === 0)
    return runConcl === "success" && okJob(val) && other.every((j) => okJob(j, "skipped"));
  const count = other.length === 0 ? shards[0]?.count : undefined;
  if (count === undefined || count < 1 || count > 256) return false;
  const seen = new Set<number>();
  return shards.every((s) => {
    const ok =
      s.count === count && s.index >= 1 && s.index <= count && !seen.has(s.index) && okJob(s.job);
    seen.add(s.index);
    return ok;
  });
}

function classifyFullRun(run: Run, jobs: readonly Job[], ctx: PrContext): Verdict {
  const [sel, fuzz, rules, val] = [
    uniq(jobs, "Select unit shards"),
    uniq(jobs, "Gate fuzz"),
    uniq(jobs, "Repository rules check"),
    uniq(jobs, "validate"),
  ];
  if (!sel) return { kind: "doubt", reason: "missing Select unit shards" };
  if (sel.conclusion === "skipped" && (!fuzz || fuzz.conclusion === "skipped"))
    return { kind: "metadata_only", rulesFailed: !okJob(rules) };
  if (!okJob(sel)) return { kind: "full_unverified", reason: "selection did not succeed" };
  const stamp = verifyStamp(sel, ctx);
  if (stamp !== "match")
    return stamp === "stale" ? { kind: "stale" } : { kind: "full_unverified", reason: "bad stamp" };
  const extraFail = jobs.some(
    (j) =>
      !KNOWN.has(j.name) &&
      !isUnit(j.name) &&
      j.conclusion !== "success" &&
      j.conclusion !== "skipped",
  );
  if (
    !okJob(fuzz) ||
    !verifyUnitJobs(jobs, run.conclusion, val) ||
    extraFail ||
    rules?.status !== "completed"
  )
    return { kind: "full_unverified", reason: "fuzz, shards, or rules incomplete" };
  if (run.conclusion === "success" && rules.conclusion === "success" && okJob(val))
    return { kind: "full_verified", runId: run.id, rulesVerified: true };
  if (run.conclusion === "failure" && rules.conclusion === "failure")
    return { kind: "full_verified", runId: run.id, rulesVerified: false };
  return { kind: "full_unverified", reason: "run conclusion inconsistent with jobs" };
}

function evaluateSnapshot(ctx: PrContext, deps: ReuseDeps): ReuseDecision | "active" {
  const url = `repos/${ctx.repo}/actions/workflows/validate.yml/runs?event=pull_request&head_sha=${ctx.headSha}&per_page=100`;
  const runs = parseMatchingRuns(deps.ghApi(url), ctx);
  if (!runs) return fail("invalid runs response");
  let hasActive = false;
  let metaRulesFailed = false;
  const verified: { runId: number; rulesVerified: boolean }[] = [];
  for (const run of runs) {
    if (ACTIVE.has(run.status)) {
      hasActive = true;
      continue;
    }
    if (run.status !== "completed") return fail(`unexpected status: ${run.status}`);
    if (run.conclusion === "cancelled") continue;
    if ((run.conclusion !== "success" && run.conclusion !== "failure") || run.runAttempt !== 1)
      return fail("unverifiable completed run");
    const jobs = fetchRunJobs(run.id, ctx, deps);
    if (!jobs) return fail("incomplete jobs payload");
    const v = classifyFullRun(run, jobs, ctx);
    if (v.kind === "doubt" || v.kind === "full_unverified") return fail(v.reason);
    if (v.kind === "metadata_only" && v.rulesFailed) metaRulesFailed = true;
    if (v.kind === "full_verified") verified.push(v);
  }
  if (hasActive) return "active";
  const first = verified[0];
  if (!first) return fail("no verified completed run");
  const rulesVerified = !metaRulesFailed && verified.every((i) => i.rulesVerified);
  const reason = rulesVerified
    ? "reused completed green run"
    : "reused green shards; rerunning full rules";
  return { verified: true, rulesVerified, reason, waitedMs: 0, matchedRunId: first.runId };
}

export async function decideEditReuse(
  env: Readonly<Record<string, string | undefined>>,
  deps: ReuseDeps,
): Promise<ReuseDecision> {
  const start = deps.now();
  try {
    const ctx = parseContext(env, deps);
    if (typeof ctx === "string") return fail(ctx, 0);
    const [maxWaitMs, pollMs] = [deps.maxWaitMs ?? 8 * 60 * 1000, deps.pollIntervalMs ?? 15 * 1000];
    for (;;) {
      const snap = evaluateSnapshot(ctx, deps);
      const elapsed = deps.now() - start;
      if (snap !== "active") return { ...snap, waitedMs: elapsed };
      const prRes = rec(deps.ghApi(`repos/${ctx.repo}/pulls/${ctx.prNumber}`));
      const base = rec(prRes?.base);
      if (
        rec(prRes?.head)?.sha !== ctx.headSha ||
        base?.sha !== ctx.baseSha ||
        base.ref !== ctx.baseRef
      )
        return fail("pr head or base changed", elapsed);
      const remaining = maxWaitMs - elapsed;
      if (remaining <= 0) return fail("bounded wait timed out", elapsed);
      await deps.sleep(Math.min(pollMs, remaining));
    }
  } catch {
    return fail("api or runtime error", Math.max(0, deps.now() - start));
  }
}

const exec = (cmd: string, args: readonly string[]) =>
  execFileSync(cmd, args, { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "pipe"] });
const defaultDeps = (): ReuseDeps => ({
  readFile: (p) => readFileSync(p, "utf8"),
  gitParents: () =>
    exec("git", ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(/\s+/u).filter(Boolean),
  ghApi: (endpoint) => JSON.parse(exec("gh", ["api", endpoint])) as unknown,
  now: () => Date.now(),
  sleep: async (ms) => {
    await delay(ms);
  },
});

if (import.meta.main) {
  const d = await decideEditReuse(process.env, defaultDeps());
  const out = process.env.GITHUB_OUTPUT;
  if (out !== undefined && out.length > 0)
    appendFileSync(out, `verified=${d.verified}\nrules_verified=${d.rulesVerified}\n`, "utf8");
  console.log(
    `edit-reuse: verified=${d.verified} rules_verified=${d.rulesVerified} reason="${d.reason}" waited_ms=${d.waitedMs}${d.matchedRunId !== undefined ? ` run=${d.matchedRunId}` : ""}`,
  );
}
