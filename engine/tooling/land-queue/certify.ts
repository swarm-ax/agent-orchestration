import { admit } from "./admission.ts";
import { classifyFailure } from "./classify.ts";
import type { Deps, Input, Plan, sharedSteps } from "./coordinator.ts";
import {
  producerRecord,
  publishBeforeLanding,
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
  github: Deps["github"] & Pick<GitHub, "pull" | "retarget" | Writes> & PublicationDeps["github"];
  actionsStatus: Pick<GitHub, "postStatus">;
  steps: typeof sharedSteps;
  runUrl: string;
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

/** The open pulls when the batch may still land on its base; otherwise it is ejected or abandoned. */
async function certifiable(
  cycle: Cycle,
  wal: ActiveWal,
  mainTip: string,
  eject: (rejection: Rejection) => Promise<void>,
) {
  const { github, log, steps } = cycle;
  const open = await github.openPulls();
  const pulls = steps.selectPulls(open, wal, []);
  const blockers = new Map(steps.blockersOf(wal, pulls).map((b) => [b.number, b.reason]));
  if (mainTip === wal.baseSha && blockers.size === 0) return open;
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
async function postCertificates({ github, actionsStatus, runUrl, input }: Cycle, wal: ActiveWal) {
  const { candidateSha, batchId, tempBranch } = wal;
  const success = { state: "success", description: `Land queue batch ${batchId}` };
  await actionsStatus.postStatus(candidateSha, { ...success, context: "ao-land-verified" });
  const record = input.engine && producerRecord(`refs/heads/${tempBranch}`, input.engine);
  await github.postStatus(candidateSha, {
    ...success,
    context: "ao-land-certified",
    ...(record !== undefined && {
      description: record,
      target_url: `${runUrl}/attempts/${input.runAttempt}`,
    }),
  });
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
  let open = await certifiable(cycle, wal, mainTip, ops.eject.bind(null, wal, refSha));
  if (open === undefined) return undefined;
  await postCertificates(cycle, wal);
  if (input.engine !== undefined) {
    let published: boolean;
    try {
      published = await publishBeforeLanding(cycle, { ...input, baseSha }, input.engine);
    } catch (error) {
      return cycle.clean(String(error));
    }
    // A publication takes minutes, so a hold or a push can arrive in the meantime.
    if (published)
      open = await certifiable(cycle, wal, mainNow(), ops.eject.bind(null, wal, refSha));
    if (open === undefined) return undefined;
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

/** A failed publication spends the same retry budget as a lost runner. */
export const publicationFailure = (
  { pulls, infraRetries }: ActiveWal,
  nowMs: number,
): FailureDecision =>
  classifyFailure({
    steps: [
      { suite: "engine-publish", role: "suite", conclusion: "failure", infrastructure: true },
    ],
    batchSize: pulls.length,
    infraRetries,
    nowMs,
  });
