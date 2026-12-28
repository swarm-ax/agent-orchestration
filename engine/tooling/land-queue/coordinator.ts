import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { admit } from "./admission.ts";
import { planBisect } from "./bisect.ts";
import { classifyFailure, formatFailureSummary } from "./classify.ts";
import { fetchBaseAndHeads, git, redact } from "./git-ops.ts";
import { createGitHub, GitHubError, type GitHub } from "./github.ts";
import { planBatch } from "./planner.ts";
import * as state from "./state.ts";
import type { ActiveWal, QueueWal, WalPull } from "./state.ts";
import { DEFAULT_CONFIG as CONFIG } from "./types.ts";
import type { AdmittedPull, ConflictAction, PullSnapshot, StepObservation } from "./types.ts";
const REMOTE = "origin";
const MAIN = CONFIG.defaultBranch;
const SHADOW = "land/shadow-";
const WORKFLOW = "land-queue.yml";
const AGGREGATES = ["typescript / typescript", "native-engine / Native engine (ubuntu-22.04)"];
const LOST = /lost communication|received a shutdown signal|not acquired by Runner|No space left/iu;
type Results = Record<string, "success" | "failure" | "cancelled" | "skipped">;
type Outcome = { name: string; conclusion: string | null };
type RawJob = Outcome & { id: number; html_url: string; steps: Outcome[] };
export type Job = Omit<RawJob, "id"> & { notes: string[] | undefined };
type Transport = (url: string, init: RequestInit) => Promise<Response>;
export type Actions = {
  run: (id: number) => Promise<{ status: string; run_attempt: number } | undefined>;
  badJobs: (id: number) => Promise<Job[]>;
};
export type Deps = {
  repo: string;
  github: Pick<GitHub, "openPulls" | "findDispatchedRun" | "rerunFailedJobs">;
  actions: Actions;
  now: () => number;
};
type Input = { runId: number; batchId: string; prNumbers: number[]; bisectDepth: number };
type PlanInput = Input & { runAttempt: number; expectedBaseSha: string };
type FinalInput = Input & { candidateSha: string; results: Results };
type Plan = { outputs: Record<string, string>; lines: string[] };
type Judged = { shadowJudged?: string[] };
type State = { wal: (QueueWal & Judged) | null; refSha: string | null };
const keyOf = (pull: { number: number; headSha: string }) => `${pull.number}:${pull.headSha}`;
const judgedKey = (baseSha: string, pull: { number: number; headSha: string }) =>
  `${baseSha}:${keyOf(pull)}`;
const list = (items: readonly { number: number }[]) => items.map((i) => `#${i.number}`).join(", ");
const isQueueLabel = (name: string) =>
  [CONFIG.landLabel, CONFIG.urgentLabel].includes(name.toLowerCase());
function selectPulls(pulls: PullSnapshot[], wal: QueueWal | null, only: number[]) {
  return pulls.map((pull) => {
    const kept = pull.labels.filter((name) => only.length === 0 || !isQueueLabel(name));
    const labels = only.includes(pull.number) ? [...pull.labels, CONFIG.landLabel] : kept;
    return { ...pull, labels, requeueCount: wal?.requeueCounts[keyOf(pull)] ?? 0 };
  });
}
function createBranch(repo: string, branch: string, sha: string) {
  const ref = `refs/heads/${branch}`;
  const lease = `--force-with-lease=${ref}:`;
  const out = git(repo, ["push", "--porcelain", lease, "--", REMOTE, `${sha}:${ref}`]);
  if (!/^\*\t/mu.test(out)) throw new Error(`${branch} already exists; this batch does not own it`);
}
function dropBranch(repo: string, branch: string, sha: string) {
  const ref = `refs/heads/${branch}`;
  const [tip] = git(repo, ["ls-remote", "--", REMOTE, ref]).split("\t");
  if (tip !== sha) return;
  try {
    git(repo, ["push", `--force-with-lease=${ref}:${sha}`, "--", REMOTE, `:${ref}`]);
  } catch (error) {
    if (!/stale info|does not exist/u.test(String(error))) throw error;
  }
}
function release(repo: string, wal: ActiveWal, refSha: string | null, judged: string[]): State {
  dropBranch(repo, wal.tempBranch, wal.candidateSha);
  const next = { ...state.idleWal(wal), shadowJudged: [...new Set(judged)] };
  return { wal: next, refSha: state.writeWalCas(repo, REMOTE, next, refSha) };
}
async function recover(deps: Deps, wal: ActiveWal, runId: number): Promise<string | undefined> {
  const { repo, github, actions, now } = deps;
  if (!wal.tempBranch.startsWith(SHADOW)) return `batch ${wal.batchId} is not a shadow batch`;
  if ((wal.notBeforeMs ?? 0) > now()) return `batch ${wal.batchId} is backing off`;
  const match = { batchId: wal.batchId, sinceMs: wal.updatedAt - 60_000 };
  const prior = wal.validationRunId ?? (await github.findDispatchedRun(WORKFLOW, MAIN, match));
  const run = prior === undefined || prior === runId ? undefined : await actions.run(prior);
  if (run && run.status !== "completed") return `batch ${wal.batchId} still runs in ${prior}`;
  const { kind } = state.reconcileWal(repo, fetchBaseAndHeads(repo, REMOTE, MAIN, []), wal);
  const spent = !run || run.run_attempt >= wal.attempt + wal.infraRetries;
  if (kind !== "resume-batch" || spent || prior === undefined) return undefined;
  try {
    await github.rerunFailedJobs(prior);
  } catch (error) {
    if (error instanceof GitHubError && error.status >= 400 && error.status < 500) return undefined;
    throw error;
  }
  return `batch ${wal.batchId}: asked run ${prior} to rerun its failed jobs`;
}
function planUnjudged(repo: string, baseSha: string, pulls: PullSnapshot[], judged: string[]) {
  const { admitted } = admit(pulls);
  const byNumber = new Map(admitted.map((item) => [item.pull.number, item]));
  const lineage = (item?: AdmittedPull): number[] =>
    item ? [item.pull.number, ...lineage(byNumber.get(item.parent ?? 0))] : [];
  const dropped: ConflictAction[] = [];
  let fresh = admitted.filter(({ pull }) => !judged.includes(judgedKey(baseSha, pull)));
  for (;;) {
    const kept = new Set(fresh.flatMap(lineage));
    const wanted = pulls.filter(({ number }) => kept.has(number) || !byNumber.has(number));
    const batch = planBatch({ repo, baseSha, pulls: wanted });
    const merged = new Set(batch.entries.map((entry) => entry.number));
    const failed = new Map(batch.conflicts.map((conflict) => [conflict.number, conflict]));
    const stuck =
      fresh.find(({ pull }) => failed.has(pull.number)) ??
      fresh.find((item) => lineage(item).some((number) => merged.has(number)));
    if (stuck === undefined || fresh.some(({ pull }) => merged.has(pull.number)))
      return { ...batch, conflicts: [...dropped, ...batch.conflicts] };
    const { number } = stuck.pull;
    const reason = "stack-over-batch-cap";
    dropped.push(failed.get(number) ?? { number, action: "defer", reason, files: [] });
    fresh = fresh.filter((item) => item !== stuck);
  }
}
export async function planShadowCycle(deps: Deps, input: PlanInput): Promise<Plan> {
  const { repo, github, now } = deps;
  const { runId, runAttempt, batchId, prNumbers, bisectDepth, expectedBaseSha } = input;
  const none = (...lines: string[]): Plan => ({ outputs: { has_batch: "false" }, lines });
  let { wal, refSha }: State = state.readWal(repo, REMOTE);
  if (wal !== null && wal.batchId !== null) {
    const wait = await recover(deps, wal, runId);
    if (wait !== undefined) return none(wait);
    ({ wal, refSha } = release(repo, wal, refSha, wal.shadowJudged ?? []));
  }
  const pulls = selectPulls(await github.openPulls(), wal, prNumbers);
  const queued = new Set(pulls.filter((p) => p.labels.some(isQueueLabel)).map((p) => p.number));
  const closed = prNumbers.filter((number) => !queued.has(number));
  const lines = closed.map((number) => `- #${number} ejected: not-open`);
  if (queued.size === 0) return none("no queued pull requests", ...lines);
  const heads = admit(pulls).admitted.map(({ pull }) => pull.headSha);
  const baseSha = fetchBaseAndHeads(repo, REMOTE, MAIN, heads);
  if (expectedBaseSha !== "" && baseSha !== expectedBaseSha)
    return none(`main advanced from ${expectedBaseSha} to ${baseSha}; bisect a new batch instead`);
  const open = new Map(pulls.map((pull) => [judgedKey(baseSha, pull), pull.baseRef]));
  const shadowJudged = (wal?.shadowJudged ?? []).filter((key) => open.has(key));
  const skip = prNumbers.length === 0 ? shadowJudged : [];
  const batch = planUnjudged(repo, baseSha, pulls, skip);
  const { entries, tipSha } = batch;
  for (const { number, reason } of [...batch.waiting, ...batch.ejected])
    if (queued.has(number)) lines.push(`- #${number} not admitted: ${reason}`);
  for (const { number, action, reason, files } of batch.conflicts)
    lines.push(`- #${number} ${action}: ${reason} ${JSON.stringify(files)}`);
  if (batch.overCap.length > 0) lines.push(`- over the batch cap: ${batch.overCap.join()}`);
  if (entries.length === 0)
    return none(`nothing new to batch; ${skip.length} already judged on ${baseSha}`, ...lines);
  const tempBranch = `${SHADOW}${batchId}`;
  const walPulls = entries.map(({ number, headSha }) => {
    const originalBase = open.get(judgedKey(baseSha, { number, headSha })) ?? MAIN;
    return { number, headSha, originalBase, retargeted: false };
  });
  const requeueCounts = wal?.requeueCounts ?? {};
  const ids = { batchId, baseSha, candidateSha: tipSha, tempBranch, validationRunId: runId };
  const counts = { attempt: runAttempt, infraRetries: 0, requeueCounts, updatedAt: now() };
  const next: ActiveWal & Judged = { version: 1, ...ids, ...counts, pulls: walPulls, shadowJudged };
  createBranch(repo, tempBranch, tipSha);
  try {
    refSha = state.writeWalCas(repo, REMOTE, next, refSha);
  } catch (error) {
    dropBranch(repo, tempBranch, tipSha);
    throw error;
  }
  const shas = { base_sha: baseSha, candidate_sha: tipSha, wal_ref_sha: refSha };
  const names = { batch_id: batchId, temp_branch: tempBranch, bisect_depth: String(bisectDepth) };
  const title = `batch ${batchId}: ${list(entries)}, base ${baseSha}, candidate ${tipSha}`;
  return { outputs: { has_batch: "true", ...names, ...shas }, lines: [title, ...lines] };
}
export function observeJobs(results: Results, jobs: Job[]): StepObservation[] {
  return Object.entries(results).flatMap(([suite, result]): StepObservation[] => {
    const plain = { suite, role: "suite" } as const;
    if (result === "success" || result === "skipped") return [{ ...plain, conclusion: result }];
    const bad = jobs.filter((job) => job.name.startsWith(`${suite} / `));
    const own = bad.filter((job) => !AGGREGATES.includes(job.name));
    const seen = (own.length > 0 ? own : bad).map((job): StepObservation => {
      const noted = (pattern: RegExp) => (job.notes ?? []).some((note) => pattern.test(note));
      const unknown = job.notes === undefined;
      if (job.conclusion === "timed_out" || noted(/maximum execution time/u))
        return { ...plain, conclusion: "timed_out", infrastructure: unknown };
      if (job.conclusion !== "failure") return { ...plain, conclusion: "cancelled" };
      const upload =
        job.steps.length > 0 && job.steps.every(({ name }) => name.startsWith("Upload "));
      const infrastructure = unknown || job.steps.length === 0 || noted(LOST);
      const oom = noted(/^Process completed with exit code 137\b/u);
      const role = upload ? "artifact-upload" : "suite";
      return { suite, role, conclusion: "failure", infrastructure, oom };
    });
    const failed = seen.filter((step) => step.conclusion !== "cancelled");
    if (failed.length > 0) return failed;
    return seen.length > 0 ? seen : [{ ...plain, conclusion: result, infrastructure: true }];
  });
}
function entriesOf(repo: string, wal: ActiveWal) {
  fetchBaseAndHeads(repo, REMOTE, MAIN, [wal.candidateSha]);
  const range = `${wal.baseSha}..${wal.candidateSha}`;
  const rows = git(repo, ["log", "--first-parent", "--format=%H %P", range]).split("\n");
  const merges = new Map(rows.map((row) => row.split(" ")).map(([sha, , head]) => [head, sha]));
  return wal.pulls.map(({ number, headSha }) => {
    const commitSha = merges.get(headSha);
    if (commitSha === undefined) throw new Error(`candidate has no merge commit for #${number}`);
    return { number, headSha, commitSha };
  });
}
async function certify({ repo, github }: Deps, wal: ActiveWal, prNumbers: number[]) {
  const live = admit(selectPulls(await github.openPulls(), wal, prNumbers));
  const ready = new Map(live.admitted.map((item) => [keyOf(item.pull), item]));
  const reasons = new Map([...live.waiting, ...live.ejected].map((v) => [v.number, v.reason]));
  const batched = new Set(wal.pulls.map(({ number }) => number));
  const intact = (pull: WalPull) => {
    const item = ready.get(keyOf(pull));
    if (item?.pull.baseRef !== pull.originalBase) return false;
    return item.parent === undefined || batched.has(item.parent);
  };
  const blockers = wal.pulls
    .filter((pull) => !intact(pull))
    .map(({ number }) => `- #${number}: ${reasons.get(number) ?? "closed, or head or base moved"}`);
  if (fetchBaseAndHeads(repo, REMOTE, MAIN, []) !== wal.baseSha)
    blockers.push("- main moved during validation");
  const pass = `PASS (would certify & push) ${wal.candidateSha}: ${list(wal.pulls)}`;
  const certified = blockers.length === 0;
  return { certified, lines: certified ? [pass] : ["GREEN but NOT certifiable", ...blockers] };
}
function bisectLines(repo: string, wal: ActiveWal, depth: number): string[] {
  const entries = entriesOf(repo, wal);
  const step = planBisect(entries, depth);
  if (step.kind !== "probe") return [`bisect: ${step.kind} ${list(entries)}`];
  const { prefix, suffix, probeCommitSha, nextDepth } = step;
  const numbers = prefix.map((entry) => entry.number).join();
  const flags = `-f base_sha=${wal.baseSha} -f pr_numbers=${numbers} -f bisect_depth=${nextDepth}`;
  return [
    `bisect: probe ${probeCommitSha} with prefix ${list(prefix)}, then suffix ${list(suffix)}`,
    `next: gh workflow run ${WORKFLOW} ${flags}`,
  ];
}
export async function finalizeShadowCycle(deps: Deps, input: FinalInput): Promise<string[]> {
  const { repo, actions, now } = deps;
  const { runId, batchId, candidateSha, prNumbers, bisectDepth, results } = input;
  const { wal, refSha }: State = state.readWal(repo, REMOTE);
  const ours = wal?.batchId === batchId && wal.candidateSha === candidateSha;
  if (!ours || wal.validationRunId !== runId || !wal.tempBranch.startsWith(SHADOW))
    return [`batch ${batchId} is no longer active; nothing to do`];
  const green = CONFIG.requiredSuites.every((suite) => results[suite] === "success");
  const jobs = green ? [] : await actions.badJobs(runId);
  const steps = observeJobs(results, jobs);
  const { infraRetries, pulls } = wal;
  const nowMs = now();
  const decision = classifyFailure({ steps, batchSize: pulls.length, infraRetries, nowMs });
  const earlier = wal.shadowJudged ?? [];
  const judged = [...earlier, ...pulls.map((pull) => judgedKey(wal.baseSha, pull))];
  if (decision.action === "pass") {
    const { certified, lines } = await certify(deps, wal, prNumbers);
    release(repo, wal, refSha, certified ? judged : earlier);
    return lines;
  }
  const why = `${decision.failureClass} in batch ${batchId} (${list(pulls)})`;
  if (decision.action === "retry-failed-jobs" || decision.action === "backoff") {
    const retry = decision.action === "retry-failed-jobs";
    const change = retry
      ? { infraRetries: infraRetries + 1 }
      : { notBeforeMs: decision.notBeforeMs };
    state.writeWalCas(repo, REMOTE, { ...wal, ...change, updatedAt: nowMs }, refSha);
    return [
      `${retry ? "RETRY once, on the next queue turn" : "BACKOFF"}: ${why}; no pull is blamed`,
    ];
  }
  const bisect = bisectLines(repo, wal, bisectDepth);
  release(repo, wal, refSha, judged);
  const failed = jobs.map((job) => `- ${job.name}: ${job.steps.map((s) => s.name).join()}`);
  const jobUrl = jobs[0]?.html_url ?? "";
  const lead = { pr: pulls[0]?.number ?? 0, headSha: pulls[0]?.headSha ?? candidateSha };
  const lines = [`FAIL: ${why}`, ...failed, ...bisect];
  return [formatFailureSummary({ ...lead, requestId: batchId, jobUrl, lines }).body];
}
export function createActions(slug: string, token: string, transport: Transport = fetch): Actions {
  const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${token}` };
  async function fetchPage(path: string, tries = 3): Promise<Response | undefined> {
    const init = { headers, signal: AbortSignal.timeout(30_000) };
    const url = `https://api.github.com/repos/${slug}/${path}`;
    const response = await transport(url, init).catch(() => undefined);
    if (response?.ok === true) return response;
    if (response?.status === 404) return undefined;
    if (tries > 1 && (response === undefined || response.status >= 500))
      return fetchPage(path, tries - 1);
    throw new Error(`GitHub GET ${path} failed (${response?.status ?? "network"})`);
  }
  const get = async <T>(path: string) => (await (await fetchPage(path))?.json()) as T | undefined;
  async function readNotes(job: number): Promise<string[] | undefined> {
    const notes: string[] = [];
    for (let page = 1; page <= 10; page++) {
      const path = `check-runs/${job}/annotations?per_page=100&page=${page}`;
      const response = await fetchPage(path);
      if (response === undefined) return undefined;
      notes.push(...((await response.json()) as { message: string }[]).map((n) => n.message));
      if (!/rel="next"/u.test(response.headers.get("link") ?? "")) return notes;
    }
    return undefined;
  }
  return {
    run: (id) => get(`actions/runs/${id}`),
    async badJobs(id) {
      const path = `actions/runs/${id}/jobs?filter=latest&per_page=100`;
      const page = await get<{ total_count: number; jobs: RawJob[] }>(path);
      if (page === undefined || page.total_count > page.jobs.length)
        throw new Error(`incomplete job list for run ${id}`);
      const fine = [null, "success", "skipped", "neutral"];
      const bad = page.jobs.filter(({ conclusion }) => !fine.includes(conclusion));
      const annotated = bad.map(async (job) => {
        const steps = job.steps.filter(({ conclusion }) => conclusion === "failure");
        return { ...job, steps, notes: await readNotes(job.id).catch(() => undefined) };
      });
      return Promise.all(annotated);
    },
  };
}
export type Command =
  | { command: "plan"; input: PlanInput }
  | { command: "finalize"; input: FinalInput };
export function parseCommand(argv: readonly string[], runId: number, attempt: string): Command {
  const names = [
    "mode",
    "batch-id",
    "pr-numbers",
    "bisect-depth",
    "candidate-sha",
    "expected-base-sha",
  ];
  const flags = [...names, ...CONFIG.requiredSuites].map((name) => [name, { type: "string" }]);
  const options = Object.fromEntries(flags) as Record<string, { type: "string" }>;
  const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options });
  const read = (name: string, valid: RegExp, fallback = "") => {
    const given = values[name] ?? "";
    const value = given === "" ? fallback : given;
    if (valid.test(value)) return value;
    throw new Error(`invalid ${name}`);
  };
  read("mode", /^shadow$/u);
  if (!Number.isSafeInteger(runId) || runId < 1) throw new Error("invalid GITHUB_RUN_ID");
  if (!/^[1-9]\d{0,5}$/u.test(attempt)) throw new Error("invalid GITHUB_RUN_ATTEMPT");
  const batchId = read("batch-id", /^[A-Za-z0-9][\w-]{0,63}$/u, `${runId}-${attempt}`);
  const csv = read("pr-numbers", /^(?:[1-9]\d{0,8}(?:, ?[1-9]\d{0,8})*)?$/u);
  const bisectDepth = Number(read("bisect-depth", /^[0-4]$/u, "0"));
  const input = { runId, batchId, prNumbers: csv ? csv.split(",").map(Number) : [], bisectDepth };
  const [command] = positionals;
  if (positionals.length === 1 && command === "plan") {
    const expectedBaseSha = read("expected-base-sha", /^(?:[0-9a-f]{40})?$/u);
    return { command, input: { ...input, runAttempt: Number(attempt), expectedBaseSha } };
  }
  if (positionals.length !== 1 || command !== "finalize") throw new Error("use plan or finalize");
  const candidateSha = read("candidate-sha", /^[0-9a-f]{40}$/u);
  const known = /^(?:success|failure|cancelled|skipped)$/u;
  const results = CONFIG.requiredSuites.map((suite) => [suite, read(suite, known)]);
  return {
    command,
    input: { ...input, candidateSha, results: Object.fromEntries(results) as Results },
  };
}
const basicOf = (token: string) => Buffer.from(`x-access-token:${token}`).toString("base64");
export function scrub(text: string, env: NodeJS.ProcessEnv): string {
  const tokens = [env["GH_TOKEN"] ?? "", env["ACTIONS_TOKEN"] ?? ""].filter((t) => t !== "");
  const secrets = tokens.flatMap((token) => [basicOf(token), token]);
  const masked = secrets.reduce((rest, secret) => rest.replaceAll(secret, "***"), text);
  return redact(masked).replaceAll(/\bbasic [A-Za-z0-9+/=]{16,}/giu, "basic ***");
}
async function main(env: NodeJS.ProcessEnv) {
  const need = (name: string) => {
    const value = env[name] ?? "";
    if (value !== "") return value;
    throw new Error(`set ${name}`);
  };
  const [slug, token] = [need("GITHUB_REPOSITORY"), need("GH_TOKEN")];
  const [runId, attempt] = [Number(need("GITHUB_RUN_ID")), need("GITHUB_RUN_ATTEMPT")];
  const parsed = parseCommand(process.argv.slice(2), runId, attempt);
  env["GIT_CONFIG_COUNT"] = "1";
  env["GIT_CONFIG_KEY_0"] = "http.https://github.com/.extraheader";
  env["GIT_CONFIG_VALUE_0"] = `AUTHORIZATION: basic ${basicOf(token)}`;
  const github = createGitHub({ repo: slug, token });
  const actions = createActions(slug, need("ACTIONS_TOKEN"));
  const deps: Deps = { repo: process.cwd(), github, actions, now: Date.now };
  const { outputs, lines } =
    parsed.command === "plan"
      ? await planShadowCycle(deps, parsed.input)
      : { outputs: {}, lines: await finalizeShadowCycle(deps, parsed.input) };
  const report = scrub(`### Land queue shadow ${parsed.command}\n\n${lines.join("\n")}\n`, env);
  console.log(report);
  appendFileSync(need("GITHUB_STEP_SUMMARY"), report);
  const rows = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`);
  appendFileSync(need("GITHUB_OUTPUT"), rows.join(""));
}
if (import.meta.main)
  await main(process.env).catch((error: unknown) => {
    console.error(
      scrub(`error: ${error instanceof Error ? error.message : String(error)}`, process.env),
    );
    process.exitCode = 1;
  });
