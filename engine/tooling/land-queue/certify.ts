import { admit } from "./admission.ts";
import { classifyFailure } from "./classify.ts";
import type { Deps, Input, Plan, sharedSteps } from "./coordinator.ts";
import {
  DEADLINE_MS,
  within,
  producerRecord,
  prebuildable,
  publishBeforeLanding,
  staleBuilder,
  type PublicationDeps,
} from "./engine-publication.ts";
import { fetchBaseAndHeads, isAncestor, pushAtomicLand } from "./git-ops.ts";
import type { GitHub } from "./github.ts";
import { retargetBeforePush } from "./retarget.ts";
import type { ActiveWal, Own, SaveBatch } from "./state.ts";
import { DEFAULT_CONFIG as CONFIG, type FailureDecision, type PullSnapshot } from "./types.ts";

export type { Input, Plan };
export const REMOTE = "origin";
export const MAIN = CONFIG.defaultBranch;

type Writes = "dispatchWorkflow" | "removeLabel" | "commentFailure" | "postStatus";
export type LiveDeps = Omit<Deps, "github"> & {
  github: Deps["github"] &
    Pick<
      GitHub,
      "pull" | "retarget" | "checkRunsRest" | "latestPushRunsRest" | "runJobsRest" | Writes
    > &
    PublicationDeps["github"];
  actionsStatus: Pick<GitHub, "postStatus">;
  steps: typeof sharedSteps;
  runUrl: string;
  workflowSha: string;
  clean: (text: string) => string;
  sleep: (ms: number) => Promise<unknown>;
};
export type Cycle = LiveDeps & { input: Input; log: string[]; own: Own };
type Sha = string | null;
export type Rejection = { open: PullSnapshot[]; reasons: Map<number, string[]>; jobUrl?: string };
/** What certification needs from the queue that holds the batch. */
export type Ops = {
  land: (wal: ActiveWal, refSha: Sha) => Promise<void>;
  eject: (wal: ActiveWal, refSha: Sha, rejection: Rejection) => Promise<void>;
  abandon: (wal: ActiveWal, refSha: Sha) => Promise<unknown>;
  continueQueue: (wal: ActiveWal) => Promise<void>;
  save: (wal: ActiveWal, old: Sha) => ReturnType<SaveBatch>;
};

/**
 * What keeps the batch from landing on its base right now. It only reads; main is read after the
 * pulls, so a tip that moved during that lookup counts.
 */
async function eligibility(cycle: Cycle, wal: ActiveWal, mainTip: () => string) {
  const { github, steps } = cycle;
  const members = wal.pulls.filter((pull) => pull.external !== true);
  // A base that this queue retargeted reads as the original one; any other base of that pull blocks.
  const retargeted = new Map(
    members.filter((p) => p.retargeted).map((p) => [p.number, p.originalBase]),
  );
  const open = (await github.openPulls()).map((pull) => {
    const original = retargeted.get(pull.number);
    if (original === undefined) return pull;
    return { ...pull, baseRef: pull.baseRef === MAIN ? original : "" };
  });
  const pulls = steps.selectPulls(open, wal, []);
  const found = steps.blockersOf({ ...wal, pulls: members }, pulls);
  const blockers = new Map(found.map((b) => [b.number, b.reason]));
  return { open, pulls, blockers, eligible: mainTip() === wal.baseSha && blockers.size === 0 };
}

class Ineligible extends Error {}

/** The open pulls when the batch may still land on its base; otherwise it is ejected or abandoned. */
async function certifiable(
  cycle: Cycle,
  wal: ActiveWal,
  mainTip: string,
  eject: (rejection: Rejection) => Promise<void>,
) {
  const { log } = cycle;
  const { open, pulls, blockers, eligible } = await eligibility(cycle, wal, () => mainTip);
  if (eligible) return open;
  log.push("GREEN but NOT certifiable", ...[...blockers].map(([n, why]) => `- #${n}: ${why}`));
  if (mainTip !== wal.baseSha) log.push("- main moved during validation");
  const siblingLanded = mainTip !== wal.baseSha && cycle.own.lane !== undefined;
  const blamed = admit(pulls).ejected.filter(
    ({ number, reason }) =>
      !siblingLanded && blockers.has(number) && reason !== "missing-land-label",
  );
  const reasons = new Map(blamed.map(({ number, reason }) => [number, [reason]]));
  await eject({ open, reasons });
  return undefined;
}

/** Posts both certificates. The App's one also records the producer for engine-publish.yml. */
async function postCertificates(cycle: Cycle, wal: ActiveWal, engine: Input["engine"]) {
  const { github, actionsStatus, runUrl, input } = cycle;
  const { candidateSha, batchId, tempBranch } = wal;
  const success = { state: "success", description: `Land queue batch ${batchId}` };
  await actionsStatus.postStatus(candidateSha, { ...success, context: "ao-land-verified" });
  const record = engine && producerRecord(`refs/heads/${tempBranch}`, engine);
  await github.postStatus(candidateSha, {
    ...success,
    context: "ao-land-certified",
    ...(record !== undefined && {
      description: record,
      target_url: `${runUrl}/attempts/${input.runAttempt}`,
    }),
  });
}

type Refresh = () => ReturnType<typeof certifiable>;

/**
 * The open pulls after the publication; undefined when the batch may no longer land, and the reason
 * when the publication cannot be confirmed.
 */
async function publishEligible(
  cycle: Cycle,
  wal: ActiveWal,
  engine: NonNullable<Input["engine"]>,
  { deadline, mainNow, refresh }: { deadline: number; mainNow: () => string; refresh: Refresh },
) {
  // Checked between the run lookup and the dispatch: a hold, a review or a push can arrive at any
  // time, and nothing is published for a batch that may no longer land.
  const confirm = async () => {
    if (!(await eligibility(cycle, wal, mainNow)).eligible)
      throw new Ineligible("the batch is no longer eligible; nothing was dispatched");
  };
  try {
    const candidate = { ...cycle.input, baseSha: wal.baseSha };
    await publishBeforeLanding(cycle, candidate, engine, { deadline, confirm });
  } catch (error) {
    if (error instanceof Ineligible && (await refresh()) === undefined) return undefined;
    return cycle.clean(String(error));
  }
  return refresh();
}

/** Returns why the engine could not be published; the batch then stays held and nothing lands. */
export async function certify(
  cycle: Cycle,
  wal: ActiveWal,
  refSha: Sha,
  ops: Ops,
): Promise<string | undefined> {
  const { repo, github, input, log } = cycle;
  const { baseSha, candidateSha } = wal;
  const mainNow = () => fetchBaseAndHeads(repo, REMOTE, MAIN, [candidateSha]);
  const mainTip = mainNow();
  if (isAncestor(repo, candidateSha, mainTip)) {
    await ops.land(wal, refSha);
    return undefined;
  }
  const refresh = (held: ActiveWal, sha: Sha) =>
    certifiable(cycle, held, mainNow(), ops.eject.bind(null, held, sha));
  let open = await certifiable(cycle, wal, mainTip, ops.eject.bind(null, wal, refSha));
  if (open === undefined) return undefined;
  let { engine } = input;
  // One wall clock for every call of the publication.
  const deadline = cycle.now() + DEADLINE_MS;
  if (engine !== undefined && staleBuilder(repo, cycle.workflowSha, baseSha)) {
    // A batch that changes the producer was not verified by this run, and no release stands in for it.
    let released = prebuildable(repo, baseSha, candidateSha);
    try {
      if (released) {
        const lookup = github.releasePublished(`engine-src-${engine.sourceHash}`);
        released = await within(cycle.now, deadline, lookup);
      }
    } catch (error) {
      return cycle.clean(String(error));
    }
    if (!released) {
      await ops.abandon(wal, refSha);
      log.push("NOT landed: this run has older build workflows than main; no pull is blamed");
      await ops.continueQueue(wal);
      return undefined;
    }
    // Only the published release is reused: an artifact of older workflows is not accepted.
    engine = { ...engine, artifact: "", digest: "" };
  }
  await postCertificates(cycle, wal, engine);
  if (engine !== undefined) {
    const gate = { deadline, mainNow, refresh: () => refresh(wal, refSha) };
    const after = await publishEligible(cycle, wal, engine, gate);
    if (typeof after === "string") return after;
    if (after === undefined) return undefined;
    open = after;
  }
  const target = { github, repo, remote: REMOTE, defaultBranch: MAIN };
  const writeWal = (_repo: string, _remote: string, next: ActiveWal, old: Sha) =>
    ops.save(next, old).refSha;
  const moved = await retargetBeforePush({ ...target, wal, refSha, openPulls: open, writeWal });
  if (!moved.ok) {
    const reasons = new Map([[moved.failedPr ?? 0, [`GitHub refused to retarget it to ${MAIN}`]]]);
    await ops.eject(moved.wal, moved.refSha, { open, reasons });
    return undefined;
  }
  // The pulls can change during the retarget. A moved main is left to the lease of the atomic push,
  // which blames no pull.
  if (mainNow() === baseSha && (await refresh(moved.wal, moved.refSha)) === undefined)
    return undefined;
  try {
    pushAtomicLand(repo, REMOTE, candidateSha, baseSha, MAIN, wal.tempBranch);
  } catch (error) {
    const tip = fetchBaseAndHeads(repo, REMOTE, MAIN, []);
    if (!isAncestor(repo, candidateSha, tip)) {
      await ops.abandon(moved.wal, moved.refSha);
      if (tip === baseSha) throw error;
      log.push("NOT landed: main moved before the push; no pull is blamed");
      await ops.continueQueue(moved.wal);
      return undefined;
    }
  }
  await ops.land(moved.wal, moved.refSha);
  return undefined;
}

/**
 * A failed publication spends the same retry budget as a lost runner. Without a source hash a rerun
 * of the failed jobs would read the same empty value, so the batch backs off and is planned again.
 */
export function publicationFailure(
  { pulls, infraRetries }: ActiveWal,
  nowMs: number,
  sourceHash: string | undefined,
): FailureDecision & { rerun?: false } {
  const unknown = sourceHash === "";
  const decision = classifyFailure({
    steps: [
      { suite: "engine-publish", role: "suite", conclusion: "failure", infrastructure: true },
    ],
    batchSize: pulls.length,
    infraRetries,
    maxInfraRetries: unknown ? 0 : 1,
    nowMs,
  });
  return unknown ? { ...decision, rerun: false } : decision;
}
