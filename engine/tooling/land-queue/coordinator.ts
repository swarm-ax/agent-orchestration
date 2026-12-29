import { appendFileSync } from "node:fs";

import { createActions, scrub, type Actions, type Results } from "./actions.ts";
import { admit } from "./admission.ts";
import { fetchBaseAndHeads, git } from "./git-ops.ts";
import { createGitHub, GitHubError, type GitHub } from "./github.ts";
import {
  finalizeFailedBatch,
  formatFailureSummary,
  judge,
  parseResults,
  wakeAfterBackoff,
  type Verdict,
} from "./judge.ts";
import * as live from "./live.ts";
import { isQueueLabel, keyOf, list, MAIN, REMOTE, SHADOW, WORKFLOW } from "./live.ts";
import { planBatch } from "./planner.ts";
import * as state from "./state.ts";
import type { ActiveWal, Lane, QueueWal, SaveBatch, WalPull } from "./state.ts";
import { DEFAULT_CONFIG as CONFIG } from "./types.ts";
import type { AdmittedPull, Prebuilt, PullSnapshot } from "./types.ts";
const FLAGS =
  "mode lane batch-id pr-numbers bisect-depth candidate-sha expected-base-sha expected-probe-tree " +
  "engine-publish source-hash hash-defect prebuilt-artifact prebuilt-digest failed-suite";
const LIVE = "land/batch-";
const BATCH_ID_RE = /^[A-Za-z0-9][\w-]{0,63}$/u;
export type Deps = {
  repo: string;
  github: Pick<GitHub, "openPulls" | "findDispatchedRun" | "rerunFailedJobs" | "dispatchWorkflow">;
  actions: Actions;
  now: () => number;
  sealEnabled?: boolean;
  backoffWake?: boolean;
};
type Ids = "batchId" | "candidateSha" | "expectedBaseSha" | "expectedProbeTree";
export type Input = Record<"runId" | "runAttempt" | "bisectDepth", number> &
  Record<Ids, string> & {
    command: "plan" | "finalize";
    lane: Lane;
    prNumbers: number[];
    results: Results;
    failedSuite?: string;
    /** Set when the queue publishes the engine before it lands. */
    engine?: Prebuilt;
  };
export type Plan = { outputs: Record<string, string>; lines: string[] };
type Sha = string | null;
type State = { wal: (QueueWal & { shadowJudged?: string[] }) | null; refSha: Sha };
const judgedKey = (base: string, p: { number: number; headSha: string }) => `${base}:${keyOf(p)}`;
function selectPulls(pulls: PullSnapshot[], wal: QueueWal | null, only: number[]) {
  return pulls.map((pull) => {
    const kept = pull.labels.filter((name) => only.length === 0 || !isQueueLabel(name));
    const labels = only.includes(pull.number) ? [...pull.labels, CONFIG.landLabel] : kept;
    return { ...pull, labels, requeueCount: wal?.requeueCounts[keyOf(pull)] ?? 0 };
  });
}
const treeOf = (repo: string, commit: string) => git(repo, ["rev-parse", `${commit}^{tree}`]);
const remoteTip = (repo: string, ref: string) =>
  git(repo, ["ls-remote", "--", REMOTE, ref]).split("\t")[0];
function pushRef(repo: string, change: string, lease: string, tolerated: RegExp): string {
  try {
    return git(repo, ["push", "--porcelain", `--force-with-lease=${lease}`, "--", REMOTE, change]);
  } catch (error) {
    if (tolerated.test(String(error))) return String(error);
    throw error;
  }
}
function dropBranch(repo: string, wal: ActiveWal, open: PullSnapshot[], prefix = SHADOW) {
  const { batchId, tempBranch, candidateSha } = wal;
  if (!BATCH_ID_RE.test(batchId) || tempBranch !== `${prefix}${batchId}`) return;
  if (open.some((pull) => [pull.headRef, pull.baseRef].includes(tempBranch))) return;
  const ref = `refs/heads/${tempBranch}`;
  if (remoteTip(repo, ref) !== candidateSha) return;
  pushRef(repo, `:${ref}`, `${ref}:${candidateSha}`, /stale info|does not exist/u);
}
async function release({ repo, github }: Deps, wal: ActiveWal, refSha: Sha, judged: string[]) {
  dropBranch(repo, wal, await github.openPulls());
  const next = { ...state.idleWal(wal), shadowJudged: [...new Set(judged)] };
  return { wal: next, refSha: state.writeWalCas(repo, REMOTE, next, refSha) };
}
async function recover(deps: Deps, wal: ActiveWal, runId: number, prefix = SHADOW) {
  const { repo, github, actions, now } = deps;
  const mode = prefix === SHADOW ? "shadow" : "live";
  if (!wal.tempBranch.startsWith(prefix)) return `batch ${wal.batchId} is not a ${mode} batch`;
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
function planUnjudged(
  repo: string,
  baseSha: string,
  pulls: PullSnapshot[],
  judged: string[],
  sealEnabled = false,
) {
  const { admitted } = admit(pulls);
  const byNumber = new Map(admitted.map((item) => [item.pull.number, item]));
  const lineage = (item?: AdmittedPull): number[] =>
    item ? [item.pull.number, ...lineage(byNumber.get(item.parent ?? 0))] : [];
  const dropped: ReturnType<typeof planBatch>["conflicts"] = [];
  let fresh = admitted.filter(({ pull }) => !judged.includes(judgedKey(baseSha, pull)));
  for (;;) {
    const kept = new Set(fresh.flatMap(lineage));
    const wanted = pulls.filter(({ number }) => kept.has(number) || !byNumber.has(number));
    const batch = planBatch({ repo, baseSha, pulls: wanted, sealEnabled });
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
function explain(batch: ReturnType<typeof planBatch>, queued: ReadonlySet<number>): string[] {
  const { conflicts, overCap } = batch;
  const refused = [...batch.waiting, ...batch.ejected].filter(({ number }) => queued.has(number));
  return [
    ...batch.notes,
    ...refused.map(({ number, reason }) => `- #${number} not admitted: ${reason}`),
    ...conflicts.map((c) => `- #${c.number} ${c.action}: ${c.reason} ${JSON.stringify(c.files)}`),
    ...overCap.map((number) => `- #${number} is over the batch cap`),
  ];
}
export async function planShadowCycle(deps: Deps, input: Input): Promise<Plan> {
  const { repo, github } = deps;
  const { runId, prNumbers, expectedBaseSha, expectedProbeTree } = input;
  const none = (...lines: string[]): Plan => ({ outputs: { has_batch: "false" }, lines });
  let { wal, refSha }: State = state.readWal(repo, REMOTE);
  if (wal?.version === 2) return none("live bisection probes are still active");
  if (wal !== null && wal.batchId !== null) {
    const wait = await recover(deps, wal, runId);
    if (wait !== undefined) return none(wait);
    ({ wal, refSha } = await release(deps, wal, refSha, wal.shadowJudged ?? []));
  }
  const pulls = selectPulls(await github.openPulls(), wal, prNumbers);
  const queued = new Set(pulls.filter((p) => p.labels.some(isQueueLabel)).map((p) => p.number));
  const lines = prNumbers.filter((n) => !queued.has(n)).map((n) => `- #${n} ejected: not-open`);
  if (queued.size === 0) return none("no queued pull requests", ...lines);
  const heads = admit(pulls).admitted.map(({ pull }) => pull.headSha);
  const baseSha = fetchBaseAndHeads(repo, REMOTE, MAIN, heads);
  if (expectedBaseSha !== "" && baseSha !== expectedBaseSha)
    return none(`bisect probe invalidated: main advanced from ${expectedBaseSha} to ${baseSha}`);
  const open = new Map(pulls.map((pull) => [judgedKey(baseSha, pull), pull.baseRef]));
  const shadowJudged = (wal?.shadowJudged ?? []).filter((key) => open.has(key));
  const skip = prNumbers.length === 0 ? shadowJudged : [];
  const batch = planUnjudged(repo, baseSha, pulls, skip, deps.sealEnabled);
  const { entries, mergeTipSha } = batch;
  lines.push(...explain(batch, queued));
  const probed =
    entries.length === prNumbers.length && treeOf(repo, mergeTipSha) === expectedProbeTree;
  if (expectedProbeTree !== "" && !probed)
    return none(`bisect probe invalidated: [${list(entries)}] is not the probed tree`, ...lines);
  if (entries.length === 0)
    return none(`nothing new to batch; ${skip.length} already judged on ${baseSha}`, ...lines);
  const extra = { shadowJudged };
  return launch(deps, input, { prefix: SHADOW, wal, refSha, pulls, batch, lines, extra });
}
type Draft = State &
  Pick<Plan, "lines"> & { prefix: string; pulls: PullSnapshot[] } & {
    batch: ReturnType<typeof planBatch>;
    extra?: { shadowJudged: string[] };
    save?: SaveBatch;
  };
function launch({ repo, now }: Pick<Deps, "repo" | "now">, input: Input, draft: Draft): Plan {
  const { runId, runAttempt, batchId } = input;
  const { prefix, wal, pulls, lines, extra } = draft;
  const { save = state.batchWriter(repo, REMOTE, { siblings: [] }) } = draft;
  const { baseSha, entries, tipSha } = draft.batch;
  const open = new Map(pulls.map((pull) => [judgedKey(baseSha, pull), pull.baseRef]));
  const tempBranch = `${prefix}${batchId}`;
  const ref = `refs/heads/${tempBranch}`;
  if (remoteTip(repo, ref) !== "") throw new Error(`${tempBranch} already exists`);
  const walPulls = entries.map(({ number, headSha }) => {
    const originalBase = open.get(judgedKey(baseSha, { number, headSha })) ?? MAIN;
    return { number, headSha, originalBase, retargeted: false };
  });
  const ids = { batchId, baseSha, candidateSha: tipSha, tempBranch, validationRunId: runId };
  const counts = { attempt: runAttempt, infraRetries: 0, updatedAt: now(), ...extra };
  const requeueCounts = wal?.requeueCounts ?? {};
  const next: ActiveWal = { version: 1, ...ids, ...counts, pulls: walPulls, requeueCounts };
  const { refSha } = save(next, draft.refSha);
  const pushed = pushRef(repo, `${tipSha}:${ref}`, `${ref}:`, /^!\t.*\t\[(?:remote )?rejected\]/mu);
  if (!/^\*\t/mu.test(pushed)) {
    save(Object.assign(state.idleWal(next), extra), refSha);
    throw new Error(`${tempBranch} already exists or was refused: ${pushed}`);
  }
  const outputs = { batch_id: batchId, base_sha: baseSha, candidate_sha: tipSha };
  const title = `batch ${batchId}: ${list(entries)}, base ${baseSha}, candidate ${tipSha}`;
  return { outputs: { has_batch: "true", ...outputs }, lines: [title, ...lines] };
}
function blockersOf(wal: ActiveWal, pulls: PullSnapshot[]) {
  const current = admit(pulls);
  const ready = new Map(current.admitted.map((item) => [keyOf(item.pull), item]));
  const reasons = new Map(
    [...current.waiting, ...current.ejected].map((v) => [v.number, v.reason]),
  );
  const batched = new Set(wal.pulls.map(({ number }) => number));
  const intact = (pull: WalPull) => {
    const item = ready.get(keyOf(pull));
    if (item?.pull.baseRef !== pull.originalBase) return false;
    return item.parent === undefined || batched.has(item.parent);
  };
  const moved = "closed, or head or base moved";
  return wal.pulls
    .filter((pull) => !intact(pull))
    .map(({ number }) => ({ number, reason: reasons.get(number) ?? moved }));
}
async function findBlockers({ repo, github }: Deps, wal: ActiveWal, prNumbers: number[]) {
  const found = blockersOf(wal, selectPulls(await github.openPulls(), wal, prNumbers));
  const blockers = found.map(({ number, reason }) => `- #${number}: ${reason}`);
  if (fetchBaseAndHeads(repo, REMOTE, MAIN, []) !== wal.baseSha)
    blockers.push("- main moved during validation");
  return blockers;
}
function bisectLines(repo: string, wal: ActiveWal, depth: number): string[] {
  const { entries, step } = live.bisectStep(repo, wal, depth);
  if (step.kind !== "probe") return [`bisect: ${step.kind} ${list(entries)}`];
  const { prefix, suffix, probeCommitSha, nextDepth } = step;
  const batch = `-f pr_numbers=${prefix.map((entry) => entry.number).join()} -f bisect_depth=${nextDepth}`;
  const pins = `-f base_sha=${wal.baseSha} -f probe_tree=${treeOf(repo, probeCommitSha)}`;
  return [
    `bisect: probe ${probeCommitSha} with prefix ${list(prefix)}, then suffix ${list(suffix)}`,
    `next: gh workflow run ${WORKFLOW} ${batch} ${pins}`,
  ];
}
export async function finalizeShadowCycle(
  deps: Deps,
  input: Input,
  prior?: Verdict,
): Promise<string[]> {
  const { repo } = deps;
  const { runId, batchId, candidateSha, prNumbers, bisectDepth } = input;
  const { wal, refSha }: State = state.readWal(repo, REMOTE);
  const ours = wal?.batchId === batchId && wal.candidateSha === candidateSha;
  if (!ours || wal.validationRunId !== runId || !wal.tempBranch.startsWith(SHADOW))
    return [`batch ${batchId} is no longer active; nothing to do`];
  const { infraRetries, pulls } = wal;
  const { decision, failed, jobUrl, nowMs } = prior ?? (await judge(deps, wal, input));
  const earlier = wal.shadowJudged ?? [];
  const judged = [...earlier, ...pulls.map((pull) => judgedKey(wal.baseSha, pull))];
  const name = `batch ${batchId} (${list(pulls)})`;
  if (decision.action === "retry-failed-jobs" || decision.action === "backoff") {
    const [verdict, change] =
      decision.action === "backoff"
        ? ["BACKOFF", { notBeforeMs: decision.notBeforeMs }]
        : ["RETRY once, on the next queue turn", { infraRetries: infraRetries + 1 }];
    state.writeWalCas(repo, REMOTE, { ...wal, ...change, updatedAt: nowMs }, refSha);
    const lines = [`${verdict}: ${decision.failureClass} in ${name}; no pull is blamed`];
    if (decision.action === "backoff") await wakeAfterBackoff(deps, input, lines);
    return lines;
  }
  const passed = decision.action === "pass";
  const bisect = passed ? [] : bisectLines(repo, wal, bisectDepth);
  const blockers = await findBlockers(deps, wal, prNumbers);
  await release(deps, wal, refSha, blockers.length === 0 ? judged : earlier);
  if (passed && blockers.length > 0) return ["GREEN but NOT certifiable", ...blockers];
  if (passed) return [`PASS (would certify & push) ${candidateSha}: ${list(pulls)}`];
  const { number: pr, headSha } = pulls[0] ?? { number: 0, headSha: candidateSha };
  const lines = [`FAIL: ${decision.failureClass} in ${name}`, ...failed, ...bisect];
  return [formatFailureSummary({ pr, headSha, requestId: batchId, jobUrl, lines }).body];
}
export const sharedSteps = {
  blockersOf,
  dropBranch,
  explain,
  judge,
  launch,
  planUnjudged,
  pushRef,
  recover,
  selectPulls,
  treeOf,
  wakeAfterBackoff,
};
export function parseCommand(
  argv: readonly string[],
  runId: number,
  attempt: string,
  mode = "shadow",
): Input {
  const [command, ...args] = argv;
  const optional = [...CONFIG.optionalSuites, "preflight", "preflight-base"];
  const names = [...FLAGS.split(" "), ...CONFIG.requiredSuites, ...optional];
  if (!args.every((arg) => names.some((name) => arg.startsWith(`--${name}=`))))
    throw new Error(`use only --name=value with ${names.join()}`);
  const read = (name: string, valid: RegExp, fallback = "") => {
    const given = args.findLast((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? "";
    const value = given === "" ? fallback : given;
    if (valid.test(value)) return value;
    throw new Error(`invalid ${name}`);
  };
  read("mode", new RegExp(`^${mode}$`, "u"));
  if (!Number.isSafeInteger(runId) || runId < 1) throw new Error("invalid GITHUB_RUN_ID");
  if (!/^[1-9]\d{0,5}$/u.test(attempt)) throw new Error("invalid GITHUB_RUN_ATTEMPT");
  if (command !== "plan" && command !== "finalize") throw new Error("use plan or finalize");
  const final = command === "finalize";
  const csv = read("pr-numbers", /^(?:[1-9]\d{0,8}(?:, ?[1-9]\d{0,8})*)?$/u);
  const optionalSha = /^(?:[0-9a-f]{40})?$/u;
  const engine = {
    sourceHash: read("source-hash", /^(?:[0-9a-f]{64})?$/u),
    artifact: read("prebuilt-artifact", /^(?:[1-9]\d{0,19})?$/u),
    digest: read("prebuilt-digest", /^(?:[0-9a-f]{64})?$/u),
    ...(read("hash-defect", /^(?:true)?$/u) === "true" && { defect: true }),
  };
  const depth = Number(read("bisect-depth", /^(?:0|[1-9]\d*)$/u, "0"));
  if (!Number.isSafeInteger(depth) || depth > CONFIG.maxBisectDepth)
    throw new Error("invalid bisect-depth");
  return {
    ...(read("engine-publish", /^(?:true|false)?$/u) === "true" ? { engine } : {}),
    command,
    lane: read("lane", /^[01]$/u, "0") === "1" ? 1 : 0,
    runId,
    runAttempt: Number(attempt),
    batchId: read("batch-id", BATCH_ID_RE, `${runId}-${attempt}`),
    prNumbers: csv ? csv.split(",").map(Number) : [],
    bisectDepth: depth,
    candidateSha: read("candidate-sha", final ? /^[0-9a-f]{40}$/u : /^$/u),
    expectedBaseSha: read("expected-base-sha", optionalSha),
    expectedProbeTree: read("expected-probe-tree", optionalSha),
    ...parseResults(read, final, optional),
  };
}
async function main(env: NodeJS.ProcessEnv, secrets: string[], basic: string) {
  const need = (name: string) => {
    const value = env[name] ?? "";
    if (value !== "") return value;
    throw new Error(`set ${name}`);
  };
  const [slug, token] = [need("GITHUB_REPOSITORY"), need("GH_TOKEN")];
  const [runId, attempt] = [Number(need("GITHUB_RUN_ID")), need("GITHUB_RUN_ATTEMPT")];
  const mode = process.argv.includes("--mode=live") ? "live" : "shadow";
  const input = parseCommand(process.argv.slice(2), runId, attempt, mode);
  env["GIT_CONFIG_COUNT"] = "1";
  env["GIT_CONFIG_KEY_0"] = "http.https://github.com/.extraheader";
  env["GIT_CONFIG_VALUE_0"] = `AUTHORIZATION: basic ${basic}`;
  const github = createGitHub({ repo: slug, token });
  const actionsToken = need("ACTIONS_TOKEN");
  const deps: live.LiveDeps = {
    repo: process.cwd(),
    sealEnabled: env["LAND_QUEUE_SEAL"] === "true",
    backoffWake: env["LAND_QUEUE_BACKOFF_WAKE"] === "true",
    now: Date.now,
    steps: sharedSteps,
    github,
    actions: createActions(slug, actionsToken),
    actionsStatus: createGitHub({ repo: slug, token: actionsToken }),
    runUrl: `https://github.com/${slug}/actions/runs/${runId}`,
    workflowSha: env["GITHUB_SHA"] ?? "",
    clean: (text) => scrub(text, secrets),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  };
  const plan = mode === "live" ? live.planLiveCycle : planShadowCycle;
  const finalizeCycle = mode === "live" ? live.finalizeLiveCycle : finalizeShadowCycle;
  const finalize = async () => {
    const run = (verdict?: Verdict) => finalizeCycle(deps, input, verdict);
    const red = Object.values(input.results).some((r) => r === "failure" || r === "cancelled");
    if (!red) return { lines: await run(), cancel: false };
    const prefix = mode === "live" ? LIVE : SHADOW;
    return finalizeFailedBatch(state.readWal(deps.repo, REMOTE).wal, input, prefix, deps, run);
  };
  const { outputs, lines, cancel } =
    input.command === "plan"
      ? { ...(await plan(deps, input)), cancel: false }
      : { outputs: {}, ...(await finalize()) };
  const report = scrub(`### Land queue ${mode} ${input.command}\n\n${lines.join("\n")}\n`, secrets);
  console.log(report);
  appendFileSync(need("GITHUB_STEP_SUMMARY"), report);
  const rows = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`);
  appendFileSync(need("GITHUB_OUTPUT"), rows.join(""));
  if (cancel) await github.cancelRun(runId);
}
if (import.meta.main) {
  const { GH_TOKEN: token = "", ACTIONS_TOKEN: actionsToken = "" } = process.env;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const secrets = [token, actionsToken, basic];
  await main(process.env, secrets, basic).catch((error: unknown) => {
    console.error(scrub(String(error), secrets));
    process.exitCode = 1;
  });
}
