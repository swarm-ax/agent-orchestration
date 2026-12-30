import { admit, cascadeDescendants } from "./admission.ts";
import { planBisect, withoutSeal } from "./bisect.ts";
import { certify, MAIN, publicationFailure, REMOTE } from "./certify.ts";
import type { Cycle, Input, LiveDeps, Ops, Plan, Rejection } from "./certify.ts";
import { formatFailureSummary } from "./classify.ts";
import { fetchBaseAndHeads, git } from "./git-ops.ts";
import { GitHubError } from "./github.ts";
import * as probes from "./probes.ts";
import { restoreRetargets, safeBranchesToDelete } from "./retarget.ts";
import * as state from "./state.ts";
import type { ActiveWal, PendingBisect, QueueWal } from "./state.ts";
import { DEFAULT_CONFIG as CONFIG } from "./types.ts";
import type { BatchEntry, BisectStep, PullSnapshot } from "./types.ts";

export { MAIN, REMOTE, type LiveDeps };
export const SHADOW = "land/shadow-";
export const WORKFLOW = "land-queue.yml";
const LIVE = "land/batch-";
const MERGE_POLLS = 5;

type Sha = string | null;
type Turn = { wal: QueueWal | null; refSha: Sha };
type Reasons = Map<number, string[]>;
type Numbered = { number: number };

export const keyOf = (p: Numbered & { headSha: string }): string => `${p.number}:${p.headSha}`;
export const list = (items: readonly Numbered[]): string =>
  items.map((i) => `#${i.number}`).join(", ");
export const isQueueLabel = (name: string): boolean =>
  [CONFIG.landLabel, CONFIG.urgentLabel].includes(name.toLowerCase());
const queueLabels = (pull: PullSnapshot) => pull.labels.filter(isQueueLabel);
const membersOf = (wal: ActiveWal) => wal.pulls.filter((pull) => pull.external !== true);

async function bestEffort({ log }: Cycle, what: string, work: () => unknown) {
  try {
    await work();
  } catch (error) {
    log.push(`- could not ${what}: ${String(error)}`);
  }
}

async function eject(cycle: Cycle, open: PullSnapshot[], reasons: Reasons, jobUrl: string) {
  const { github, input, log, clean } = cycle;
  for (const pull of open) {
    const { number: pr, headSha } = pull;
    const [reason, ...details] = reasons.get(pr) ?? [];
    const labels = queueLabels(pull);
    if (reason === undefined || labels.length === 0) continue;
    for (const label of labels) await github.removeLabel(pr, label);
    const lines = [`Removed from the land queue: ${reason}`, ...details];
    const summary = { pr, headSha, requestId: input.batchId, jobUrl, lines };
    const { dedupeKey, body } = formatFailureSummary(summary);
    const comment = () => github.commentFailure(pr, dedupeKey, clean(body));
    await bestEffort(cycle, `comment on #${pr}`, comment);
    log.push(`- #${pr} ejected: ${reason}`);
  }
}

const save = ({ repo, own }: Cycle, wal: ActiveWal | state.IdleWal, refSha: Sha) =>
  state.batchWriter(repo, REMOTE, own)(wal, refSha);

async function dispatchNext(cycle: Cycle, inputs: Record<string, string> = {}, half = "") {
  const { github, input } = cycle;
  const batchId = `n${input.runId}-${input.runAttempt}${half}`;
  await bestEffort(cycle, "dispatch the next turn", () =>
    github.dispatchWorkflow(WORKFLOW, MAIN, { batchId }, { batch_id: batchId, ...inputs }),
  );
}

async function continueQueue(cycle: Cycle, handled: ReadonlySet<number>, wal: ActiveWal) {
  const { siblings, pendingBisect } = cycle.own;
  if (siblings.length > 0) return;
  const pending = pendingBisect?.pulls.filter((number) => !handled.has(number)) ?? [];
  if (pendingBisect !== undefined && pending.length > 0)
    if (await reBisectOnMain(cycle, wal, pending, pendingBisect.depth)) return;
  const open = await cycle.github.openPulls();
  if (open.some((pull) => !handled.has(pull.number) && queueLabels(pull).length > 0))
    await dispatchNext(cycle);
}

async function abandon(cycle: Cycle, wal: ActiveWal, refSha: Sha, prefix = LIVE) {
  const { repo, github, log, steps } = cycle;
  try {
    await restoreRetargets(github, wal.pulls, MAIN);
  } catch (error) {
    const refused = (e: unknown) => e instanceof GitHubError && e.status === 422;
    if (!(error instanceof AggregateError) || !error.errors.every(refused)) throw error;
    log.push(`- GitHub refused to restore a base: ${error.errors.map(String).join("; ")}`);
  }
  steps.dropBranch(repo, wal, await github.openPulls(), prefix);
  return save(cycle, state.idleWal(wal), refSha);
}

async function ejectBatch(cycle: Cycle, wal: ActiveWal, refSha: Sha, rejection: Rejection) {
  const { open, jobUrl = cycle.runUrl } = rejection;
  const reasons = new Map(rejection.reasons);
  for (const { number, ancestor } of cascadeDescendants([...reasons.keys()], open))
    reasons.set(number, [`ancestor-ejected:#${ancestor}`]);
  await abandon(cycle, wal, refSha);
  await eject(cycle, open, reasons, jobUrl);
  await continueQueue(cycle, new Set(reasons.keys()), wal);
}

async function finishLanded(cycle: Cycle, wal: ActiveWal, refSha: Sha): Promise<Turn> {
  const { repo, github, log, steps, sleep } = cycle;
  const members = membersOf(wal);
  const read = () => Promise.all(members.map(({ number }) => github.pull(number)));
  let pulls = await read();
  for (let poll = 1; poll < MERGE_POLLS && pulls.some((p) => p.state === "OPEN"); poll++) {
    await sleep(3000);
    pulls = await read();
  }
  const heads = new Set(members.map(keyOf));
  const landed = pulls.filter((pull) => heads.has(keyOf(pull)));
  for (const pull of landed)
    for (const label of queueLabels(pull))
      await bestEffort(cycle, `unlabel #${pull.number}`, () =>
        github.removeLabel(pull.number, label),
      );
  const open = (await github.openPulls()).filter((pull) => !heads.has(keyOf(pull)));
  const merged = landed.filter((pull) => pull.state === "MERGED");
  const deletable = new Set(safeBranchesToDelete(merged, open));
  for (const { headRef } of [{ headRef: MAIN }, ...open]) deletable.delete(headRef);
  for (const { headRef, headSha } of merged.filter((pull) => deletable.has(pull.headRef))) {
    const ref = `refs/heads/${headRef}`;
    await bestEffort(cycle, `delete ${headRef}`, () =>
      steps.pushRef(repo, `:${ref}`, `${ref}:${headSha}`, /stale info|does not exist/u),
    );
  }
  steps.dropBranch(repo, wal, open, LIVE);
  log.push(`LANDED ${wal.candidateSha}: ${list(members)}`);
  return save(cycle, state.idleWal(wal), refSha);
}

async function recover(cycle: Cycle, wal: ActiveWal, refSha: Sha): Promise<string | Turn> {
  const { repo, input, steps } = cycle;
  const shadow = wal.tempBranch.startsWith(SHADOW);
  const prefix = shadow ? SHADOW : LIVE;
  const prior = shadow ? { ...wal, infraRetries: 0, notBeforeMs: 0 } : wal;
  const wait = await steps.recover(cycle, prior, input.runId, prefix);
  if (wait !== undefined) return wait;
  const { kind } = state.reconcileWal(repo, fetchBaseAndHeads(repo, REMOTE, MAIN, []), wal);
  if (kind === "already-landed" && !shadow) return finishLanded(cycle, wal, refSha);
  return abandon(cycle, wal, refSha, prefix);
}

async function reconcile(cycle: Cycle, start: Turn): Promise<{ turn: Turn; waits: string[] }> {
  const waits: string[] = [];
  let turn = start;
  for (const { lane } of state.heldBatches(start.wal).map(({ own }) => own)) {
    const held = state.heldBatches(turn.wal).find(({ own }) => own.lane === lane);
    if (held === undefined) continue;
    const result = await recover({ ...cycle, own: held.own }, held.wal, turn.refSha);
    if (typeof result === "string") waits.push(result);
    else turn = result;
  }
  return { turn, waits };
}

export async function planLiveCycle(deps: LiveDeps, input: Input): Promise<Plan> {
  const { repo, github, runUrl, steps } = deps;
  const { lane, prNumbers, bisectDepth, expectedBaseSha, expectedProbeTree } = input;
  const probing = prNumbers.length > 0;
  if (probing && (bisectDepth < 1 || expectedBaseSha === "" || expectedProbeTree === ""))
    throw new Error("live pr_numbers need bisect_depth, base_sha and probe_tree");
  const log: string[] = [];
  const cycle: Cycle = { ...deps, input, log, own: { siblings: [] } };
  const none = (line: string): Plan => ({ outputs: { has_batch: "false" }, lines: [line, ...log] });
  const { turn, waits } = await reconcile(cycle, state.readWal(repo, REMOTE));
  const attaching = probing && probes.canAttach(turn.wal, { ...input, baseSha: expectedBaseSha });
  if (waits.length > 0 && !attaching) return none(waits.join("; "));
  const open = await github.openPulls();
  const selected = steps.selectPulls(open, turn.wal, []);
  const pulls = probing ? probes.labelOnly(selected, prNumbers) : selected;
  const queued = new Set(pulls.filter((p) => queueLabels(p).length > 0).map((p) => p.number));
  if (queued.size === 0) return none("no queued pull requests");
  const heads = admit(pulls).admitted.map(({ pull }) => pull.headSha);
  const baseSha = fetchBaseAndHeads(repo, REMOTE, MAIN, heads);
  if (expectedBaseSha !== "" && baseSha !== expectedBaseSha)
    return none(`bisect probe invalidated: main advanced from ${expectedBaseSha} to ${baseSha}`);
  const batch = steps.planUnjudged(repo, baseSha, pulls, []);
  const { entries, mergeTipSha, conflicts, ejected } = batch;
  log.push(...steps.explain(batch, queued));
  const same = entries.length === prNumbers.length;
  if (expectedProbeTree !== "" && !(same && steps.treeOf(repo, mergeTipSha) === expectedProbeTree))
    return none(`bisect probe invalidated: [${list(entries)}] is not the probed tree`);
  if (!probing) {
    const refused: (Numbered & { reason: string; files?: string[] })[] = [
      ...ejected,
      ...conflicts.filter(({ action }) => action === "eject"),
    ];
    const explained = refused.map(({ number, reason, files = [] }): [number, string[]] => [
      number,
      [reason, ...files.slice(0, 20).map((file) => `- ${file}`)],
    ]);
    await eject(cycle, open, new Map(explained), runUrl);
  }
  if (entries.length === 0) return none("nothing to batch");
  const own = probing ? probes.attachedTo(turn.wal, lane) : cycle.own;
  const write = state.batchWriter(repo, REMOTE, own);
  return steps.launch(deps, input, {
    ...turn,
    prefix: LIVE,
    pulls,
    batch,
    lines: log,
    save: write,
  });
}

const certification = (cycle: Cycle, members: ActiveWal): Ops => ({
  land: async (wal, refSha) => {
    await finishLanded(cycle, wal, refSha);
    await continueQueue(cycle, new Set(membersOf(members).map(({ number }) => number)), wal);
  },
  eject: (wal, refSha, rejection) => ejectBatch(cycle, wal, refSha, rejection),
  abandon: (wal, refSha) => abandon(cycle, wal, refSha),
  continueQueue: (wal) => continueQueue(cycle, new Set(), wal),
  save: (wal, old) => save(cycle, wal, old),
});

type Bisection = { entries: BatchEntry[]; step: BisectStep; mainTip: string };
export function bisectStep(repo: string, wal: ActiveWal, depth: number): Bisection {
  const mainTip = fetchBaseAndHeads(repo, REMOTE, MAIN, [wal.candidateSha]);
  const range = `${wal.baseSha}..${wal.candidateSha}`;
  const commits = git(repo, ["rev-list", "--first-parent", "--reverse", range]).split("\n");
  const merges = withoutSeal(repo, commits, wal.pulls.length);
  if (merges.length !== wal.pulls.length) throw new Error("candidate does not match its batch");
  const entries = wal.pulls.map((pull, i) => ({ ...pull, commitSha: merges[i] ?? "" }));
  return { entries, step: planBisect(entries, depth), mainTip };
}

type ProbeStep = Extract<BisectStep, { kind: "probe" }>;
async function dispatchStep(cycle: Cycle, baseSha: string, step: ProbeStep, suffixTip?: string) {
  const { repo, steps } = cycle;
  const { prefix, suffix, probeCommitSha, nextDepth: depth } = step;
  cycle.log.push(`bisect: probe ${probeCommitSha} with prefix ${list(prefix)}`);
  const left = probes.probeInputs(0, baseSha, {
    entries: prefix,
    tree: steps.treeOf(repo, probeCommitSha),
    depth,
  });
  if (suffixTip === undefined) return dispatchNext(cycle, left);
  cycle.log.push(`bisect: probe ${suffixTip} with suffix ${list(suffix)} in parallel`);
  const right = probes.probeInputs(1, baseSha, {
    entries: suffix,
    tree: steps.treeOf(repo, suffixTip),
    depth,
  });
  await dispatchNext(cycle, left, "-L");
  return dispatchNext(cycle, right, "-R");
}

async function dispatchHalves(
  cycle: Cycle,
  wal: ActiveWal,
  refSha: Sha,
  step: ProbeStep,
  pulls: PullSnapshot[],
) {
  const { repo } = cycle;
  const suffixTip = probes.independentSuffix(repo, wal.baseSha, step, pulls);
  await abandon(cycle, wal, refSha);
  return dispatchStep(cycle, wal.baseSha, step, suffixTip);
}

async function reBisectOnMain(cycle: Cycle, wal: ActiveWal, numbers: number[], depth: number) {
  const { repo, github, log, steps } = cycle;
  const open = await github.openPulls();
  const pulls = probes.labelOnly(steps.selectPulls(open, wal, []), numbers);
  const { admitted } = admit(pulls);
  if (admitted.length === 0) return false;
  const heads = admitted.map(({ pull }) => pull.headSha);
  const baseSha = fetchBaseAndHeads(repo, REMOTE, MAIN, heads);
  const { entries, mergeTipSha } = steps.planUnjudged(repo, baseSha, pulls, []);
  if (entries.length === 1) {
    log.push(`bisect: probe ${mergeTipSha} isolates ${list(entries)} on ${baseSha}`);
    const next = Math.min(depth + 1, CONFIG.maxBisectDepth);
    const half = { entries, tree: steps.treeOf(repo, mergeTipSha), depth: next };
    await dispatchNext(cycle, probes.probeInputs(0, baseSha, half));
    return true;
  }
  const step = planBisect(entries, depth);
  if (step.kind !== "probe") return false;
  const suffixTip = probes.independentSuffix(repo, baseSha, step, pulls);
  await dispatchStep(cycle, baseSha, step, suffixTip);
  return true;
}

type Verdict = Awaited<ReturnType<LiveDeps["steps"]["judge"]>>;
async function reject(
  cycle: Cycle,
  wal: ActiveWal,
  refSha: Sha,
  { failed, jobUrl, jobs }: Verdict,
) {
  const { repo, github, input, log, runUrl, own } = cycle;
  const title = `functional-defect in batch ${wal.batchId} (${list(wal.pulls)})`;
  log.push(`FAIL: ${title}`, ...failed);
  const { entries, step, mainTip } = bisectStep(repo, wal, input.bisectDepth);
  const half = membersOf(wal).map(({ number }) => number);
  const { bisectDepth: depth } = input;
  if (wal.pulls.length > 1 && own.siblings.length > 0) {
    const splittable = depth >= 1 && depth < CONFIG.maxBisectDepth;
    const deferred: PendingBisect | undefined = splittable ? { pulls: half, depth } : undefined;
    const pendingBisect = own.pendingBisect ?? deferred;
    await abandon({ ...cycle, own: { ...own, pendingBisect } }, wal, refSha);
    log.push("bisect: deferred until the sibling probe finishes; no pull is blamed");
    return;
  }
  if (wal.pulls.length > 1 && own.lane !== undefined && mainTip !== wal.baseSha) {
    await abandon(cycle, wal, refSha);
    log.push("bisect: main moved, so this half is split on the current main; no pull is blamed");
    if (await reBisectOnMain(cycle, wal, half, depth)) return;
    return continueQueue(cycle, new Set(), wal);
  }
  if (step.kind === "probe") {
    let chosen = step;
    const pulls = cycle.steps.selectPulls(await github.openPulls(), wal, []);
    try {
      const evidence = probes.attributionFiles(repo, wal.baseSha, wal.candidateSha, entries, pulls);
      if (!evidence || jobs.some((job) => job.annotationsUnavailable))
        throw new Error("evidence unavailable");
      const annotations = jobs.flatMap((job) => job.annotations ?? []);
      let paths = probes.extractFailurePaths(annotations, evidence.tree);
      if (!paths.ambiguous && paths.primary.length + paths.secondary.length === 0) {
        const job = jobs.find(
          (item) =>
            item.conclusion === "failure" &&
            item.id !== undefined &&
            !probes.AGGREGATES.includes(item.name),
        );
        if (job?.id !== undefined && cycle.actions.jobLogTail)
          paths = probes.extractFailurePaths(
            annotations,
            evidence.tree,
            await cycle.actions.jobLogTail(job.id),
          );
      }
      const partition = probes.planAttributedBisect(
        paths,
        evidence.files,
        depth,
        CONFIG.maxBisectDepth,
      );
      if (partition.reason === null) {
        const left = new Set(partition.left.map(({ number }) => number));
        const prefix = entries.filter(({ number }) => left.has(number));
        const suffix = entries.filter(({ number }) => !left.has(number));
        const tip = probes.subsetTip(repo, wal.baseSha, prefix, pulls);
        if (tip === undefined) throw new Error("subset unavailable");
        log.push(`bisect attribution: suspect ${list(suffix)}`);
        chosen = { ...step, prefix, suffix, probeCommitSha: tip };
      } else log.push(`bisect attribution fallback: ${partition.reason}`);
    } catch {
      log.push("bisect attribution fallback: evidence unavailable");
    }
    return dispatchHalves(cycle, wal, refSha, chosen, pulls);
  }
  const requeueCounts = { ...wal.requeueCounts };
  const judged = new Set(wal.pulls.map(keyOf));
  for (const key of judged) requeueCounts[key] = (requeueCounts[key] ?? 0) + 1;
  const open = await github.openPulls();
  const blamed = open.filter((pull) => judged.has(keyOf(pull)));
  const reasons = new Map(blamed.map(({ number }) => [number, [title, ...failed]]));
  const rejection = { open, reasons, jobUrl: jobUrl === "" ? runUrl : jobUrl };
  return ejectBatch(cycle, { ...wal, requeueCounts }, refSha, rejection);
}

export async function finalizeLiveCycle(deps: LiveDeps, input: Input): Promise<string[]> {
  const log: string[] = [];
  const { repo, steps } = deps;
  const { runId, batchId, candidateSha } = input;
  const { wal: stored, refSha }: Turn = state.readWal(repo, REMOTE);
  const held = state.heldBatches(stored).find(({ wal }) => {
    const ours = wal.batchId === batchId && wal.candidateSha === candidateSha;
    return ours && wal.validationRunId === runId && wal.tempBranch === `${LIVE}${batchId}`;
  });
  if (held === undefined) return [`batch ${batchId} is no longer active; nothing to do`];
  const { wal, own } = held;
  const cycle: Cycle = { ...deps, input, log, own };
  const verdict = await steps.judge(cycle, wal, input);
  let { nowMs } = verdict;
  let decision: typeof verdict.decision & { rerun?: false } = verdict.decision;
  let unpublished: string | undefined;
  // Green suites do not make an engine publishable: the batch is split or ejected like a red one.
  if (decision.action === "pass" && input.engine?.defect === true) {
    const action = wal.pulls.length > 1 ? "bisect" : "eject";
    decision = { action, failureClass: "functional-defect" };
    verdict.failed.push("- the engine sources cannot be hashed; the plan job names the error");
  }
  if (decision.action === "pass") {
    unpublished = await certify(cycle, wal, refSha, certification(cycle, wal));
    if (unpublished !== undefined) {
      // The publication takes minutes: a backoff counts from the failure, not from the verdict.
      nowMs = deps.now();
      decision = publicationFailure(wal, nowMs, input.engine?.sourceHash);
    }
  }
  if (decision.action === "pass") return log;
  else if (decision.action === "bisect" || decision.action === "eject")
    await reject(cycle, wal, refSha, verdict);
  else {
    const backoff = decision.action === "backoff";
    const change =
      decision.action === "backoff"
        ? {
            notBeforeMs: decision.notBeforeMs,
            ...(decision.rerun === false && { infraRetries: 0 }),
          }
        : { infraRetries: wal.infraRetries + 1 };
    save(cycle, { ...wal, ...change, updatedAt: nowMs }, refSha);
    const verb = backoff ? "BACKOFF" : "RETRY on the next turn";
    log.push(`${verb}: ${decision.failureClass} in batch ${batchId}; no pull is blamed`);
    if (!backoff) await dispatchNext(cycle, own.lane === undefined ? {} : { lane: `${own.lane}` });
  }
  // A failed job is what lets the next turn rerun this one.
  if (unpublished !== undefined)
    throw new Error(`engine not published, nothing landed: ${unpublished}\n${log.join("\n")}`);
  return log;
}
