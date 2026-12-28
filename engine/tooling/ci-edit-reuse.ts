import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

export type ReuseDecision = {
  readonly verified: boolean;
  readonly rulesVerified: boolean;
  readonly reason: string;
  readonly matchedRunId?: number;
};

export type ReuseDeps = {
  readonly readFile: (filePath: string) => string;
  readonly gitParents: () => string[];
  readonly gitTree: () => string;
  readonly ghApi: (endpoint: string) => unknown;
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
const STAMP_RE = /^Workflow hash ([0-9a-f]{64}) base ([0-9a-f]{40}) tree ([0-9a-f]{40})$/u;
const ACTIVE = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
const EDIT_KEYS = new Set(["title", "body"]);
const KNOWN = new Set(["Cancel runs of older heads", "validate"]);
const STEP_RULES = "Check repo rules (PRs also require a fragment for guarded changes)";
const STEP_PR_BODY = "Check required sections in skill PR bodies";
const STEP_SELECT = "Select unit tests";
const STEP_UNIT = "Run unit tests";
const STEP_FUZZ = "Fuzz changed gate rules";
const RULES_STEPS = new Set([STEP_RULES, STEP_PR_BODY]);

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
const okStep = (s: Step | undefined, c = "success") =>
  s?.status === "completed" && s.conclusion === c;
const okJob = (j: Job | undefined, c = "success") => okStep(j, c);
const fail = (reason: string): ReuseDecision => ({ verified: false, rulesVerified: false, reason });
const uniq = <T extends Step>(items: readonly T[], name: string) => {
  const m = items.filter((item) => item.name === name);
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
  const ownRunId =
    idStr !== undefined && /^[1-9]\d*$/u.test(idStr) ? pos(Number(idStr)) : undefined;
  const checkoutSha = sha(env.GITHUB_SHA);
  const eventPath = str(env.GITHUB_EVENT_PATH);
  if (
    env.GITHUB_EVENT_NAME !== "pull_request" ||
    repo === undefined ||
    !/^[\w.-]+\/[\w.-]+$/u.test(repo) ||
    ownRunId === undefined ||
    checkoutSha === undefined ||
    eventPath === undefined
  )
    return "invalid workflow env";
  const parsed = rec(JSON.parse(deps.readFile(eventPath)) as unknown);
  const meta = parsed ? parsePr(parsed, repo) : undefined;
  const parents = meta ? deps.gitParents() : [];
  const diffBase = sha(parents[1]);
  const treeSha = meta ? sha(deps.gitTree()) : undefined;
  if (
    !meta ||
    parents.length !== 3 ||
    parents[0] !== checkoutSha ||
    diffBase === undefined ||
    parents[2] !== meta.headSha ||
    treeSha === undefined
  )
    return "ineligible event or unverified merge commit";
  return {
    repo,
    ownRunId,
    ...meta,
    diffBase,
    treeSha,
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
  const steps =
    r?.steps === undefined ? [] : Array.isArray(r.steps) ? r.steps.map(parseStep) : undefined;
  if (
    !base ||
    sha(r?.head_sha) !== headSha ||
    !steps ||
    !steps.every((s): s is Step => s !== undefined)
  )
    return undefined;
  return { ...base, headSha, steps };
}

function fetchRunJobs(runId: number, ctx: PrContext, deps: ReuseDeps): Job[] | undefined {
  const collected: Job[] = [];
  let expected: number | undefined;
  for (let page = 1; page <= 3; page += 1) {
    const suffix = page === 1 ? "" : `&page=${page}`;
    const res = rec(
      deps.ghApi(`repos/${ctx.repo}/actions/runs/${runId}/attempts/1/jobs?per_page=100${suffix}`),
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
    if (jobs.length === 0 || collected.length >= expected) break;
  }
  return collected.length === expected ? collected : undefined;
}

function verifyStamp(sel: Job, ctx: PrContext): "match" | "stale" | "invalid" {
  const stamps = sel.steps.filter((s) => STAMP_RE.test(s.name));
  if (stamps.length === 0) return "stale";
  const stamp = stamps.length === 1 ? stamps[0] : undefined;
  if (stamp?.status !== "completed" || stamp.conclusion !== "success") return "invalid";
  const m = STAMP_RE.exec(stamp.name);
  return m?.[1] === ctx.workflowHash && m[2] === ctx.diffBase && m[3] === ctx.treeSha
    ? "match"
    : "stale";
}

function verifyUnitStep(unit: Step | undefined, runConcl: string | null, val: Job): boolean {
  if (!unit) return false;
  if (okStep(unit)) return true;
  return runConcl === "success" && okJob(val) && okStep(unit, "skipped");
}

function verifyMetadataOnly(
  sel: Step | undefined,
  fuzz: Step | undefined,
  unit: Step | undefined,
  rules: Step | undefined,
  prBody: Step | undefined,
): Verdict | undefined {
  if (sel?.conclusion !== "skipped" || fuzz?.conclusion !== "skipped") return undefined;
  if (unit !== undefined && unit.conclusion !== "skipped") return undefined;
  const rulesFailed =
    !okStep(prBody) || (rules !== undefined && rules.conclusion !== "skipped" && !okStep(rules));
  return { kind: "metadata_only", rulesFailed };
}

function verifyFullSteps(
  run: Run,
  val: Job,
  sel: Step | undefined,
  fuzz: Step | undefined,
  unit: Step | undefined,
): Verdict | undefined {
  if (!okStep(sel)) return { kind: "full_unverified", reason: "selection did not succeed" };
  if (!okStep(fuzz)) return { kind: "full_unverified", reason: "Gate fuzz did not succeed" };
  if (!verifyUnitStep(unit, run.conclusion, val))
    return { kind: "full_unverified", reason: "unit tests did not succeed" };
  const stepFail = val.steps.some(
    (s) => !RULES_STEPS.has(s.name) && s.conclusion !== "success" && s.conclusion !== "skipped",
  );
  return stepFail ? { kind: "full_unverified", reason: "unexpected step failure" } : undefined;
}

function classifyFullRun(run: Run, jobs: readonly Job[], ctx: PrContext): Verdict {
  const val = uniq(jobs, "validate");
  if (!val) return { kind: "doubt", reason: "missing validate" };
  const extraFail = jobs.some(
    (j) => !KNOWN.has(j.name) && j.conclusion !== "success" && j.conclusion !== "skipped",
  );
  if (extraFail) return { kind: "full_unverified", reason: "unexpected job failure" };
  const [sel, fuzz, unit, rules, prBody] = [
    uniq(val.steps, STEP_SELECT),
    uniq(val.steps, STEP_FUZZ),
    uniq(val.steps, STEP_UNIT),
    uniq(val.steps, STEP_RULES),
    uniq(val.steps, STEP_PR_BODY),
  ];
  const meta = verifyMetadataOnly(sel, fuzz, unit, rules, prBody);
  if (meta) return meta;
  const stamp = verifyStamp(val, ctx);
  if (stamp !== "match")
    return stamp === "stale" ? { kind: "stale" } : { kind: "full_unverified", reason: "bad stamp" };
  const stepProblem = verifyFullSteps(run, val, sel, fuzz, unit);
  if (stepProblem) return stepProblem;
  if (run.conclusion === "success" && okJob(val) && okStep(rules) && okStep(prBody))
    return { kind: "full_verified", runId: run.id, rulesVerified: true };
  if (
    run.conclusion === "failure" &&
    okJob(val, "failure") &&
    (rules?.conclusion === "failure" || prBody?.conclusion === "failure")
  )
    return { kind: "full_verified", runId: run.id, rulesVerified: false };
  return { kind: "full_unverified", reason: "run conclusion inconsistent with jobs" };
}

function evaluateRun(run: Run, ctx: PrContext, deps: ReuseDeps): Verdict | "ignored" | "active" {
  if (ACTIVE.has(run.status)) return "active";
  if (run.status !== "completed")
    return { kind: "doubt", reason: `unexpected status: ${run.status}` };
  if (run.conclusion === "cancelled") return "ignored";
  const conclusion = run.conclusion;
  if (
    (conclusion !== "success" && conclusion !== "failure" && conclusion !== "skipped") ||
    run.runAttempt !== 1
  )
    return { kind: "doubt", reason: "unverifiable completed run" };
  const jobs = fetchRunJobs(run.id, ctx, deps);
  if (!jobs) return { kind: "doubt", reason: "incomplete jobs payload" };
  if (conclusion !== "failure" && jobs.length > 0 && jobs.every((j) => okJob(j, "skipped")))
    return "ignored";
  if (conclusion === "skipped") return { kind: "doubt", reason: "unverifiable completed run" };
  return classifyFullRun(run, jobs, ctx);
}

export function decideEditReuse(
  env: Readonly<Record<string, string | undefined>>,
  deps: ReuseDeps,
): ReuseDecision {
  try {
    const ctx = parseContext(env, deps);
    if (typeof ctx === "string") return fail(ctx);
    const url = `repos/${ctx.repo}/actions/workflows/validate.yml/runs?event=pull_request&head_sha=${ctx.headSha}&per_page=100`;
    const runs = parseMatchingRuns(deps.ghApi(url), ctx);
    if (!runs) return fail("invalid runs response");
    let allRulesOk = true;
    let matchedRunId: number | undefined;
    for (const run of runs) {
      const v = evaluateRun(run, ctx, deps);
      if (v === "active") return fail("active run in progress");
      if (v === "ignored") continue;
      if (v.kind === "doubt" || v.kind === "full_unverified") return fail(v.reason);
      if (v.kind === "metadata_only" && v.rulesFailed) allRulesOk = false;
      if (v.kind === "full_verified") {
        matchedRunId ??= v.runId;
        allRulesOk &&= v.rulesVerified;
      }
    }
    if (matchedRunId === undefined) return fail("no verified completed run");
    const reason = allRulesOk
      ? "reused completed green run"
      : "reused green shards; rerunning full rules";
    return { verified: true, rulesVerified: allRulesOk, reason, matchedRunId };
  } catch {
    return fail("api or runtime error");
  }
}

const exec = (cmd: string, args: readonly string[]) =>
  execFileSync(cmd, args, { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "pipe"] });

if (import.meta.main) {
  const d = decideEditReuse(process.env, {
    readFile: (p) => readFileSync(p, "utf8"),
    gitParents: () =>
      exec("git", ["rev-list", "--parents", "-n", "1", "HEAD"])
        .trim()
        .split(/\s+/u)
        .filter(Boolean),
    gitTree: () => exec("git", ["rev-parse", "HEAD^{tree}"]).trim(),
    ghApi: (e) => JSON.parse(exec("gh", ["api", e])) as unknown,
  });
  const out = process.env.GITHUB_OUTPUT;
  if (out !== undefined && out.length > 0)
    appendFileSync(out, `verified=${d.verified}\nrules_verified=${d.rulesVerified}\n`, "utf8");
  console.log(
    `edit-reuse: verified=${d.verified} rules_verified=${d.rulesVerified} reason="${d.reason}"${d.matchedRunId !== undefined ? ` run=${d.matchedRunId}` : ""}`,
  );
}
