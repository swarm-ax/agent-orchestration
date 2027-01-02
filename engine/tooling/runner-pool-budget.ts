import {
  decidePoolBudget,
  loadRunnerPoolConfig,
  measureRunnerPool,
  type MeasureRunnerPoolOptions,
  type PoolSnapshot,
  type RunnerPoolConfig,
} from "@swarm-ax/swarmready-tools/runner-pool";

/** Below this the full process suite does not fit the queue job's timeout: two shards need over 35 minutes. */
export const MIN_QUEUE_SHARDS = 4;
export const MAX_QUEUE_SHARDS = 12;
/** Shards per lane while two lanes share the pool; also the budget when the pool cannot be read. */
export const MAX_TWO_LANE_SHARDS = 6;
export const POST_SELECTION_FIXED_JOBS = 2;
export const PRE_SELECTION_FIXED_JOBS = 5;
export const FIXED_LANE_JOBS = PRE_SELECTION_FIXED_JOBS + POST_SELECTION_FIXED_JOBS;
const SECOND_LANE_COST = MAX_TWO_LANE_SHARDS + FIXED_LANE_JOBS;

export type QueueShardBudget = { maxShards: number; degradedReason: string | null };

export function decideQueueShards(
  config: RunnerPoolConfig,
  snapshot: PoolSnapshot,
): QueueShardBudget {
  const fixedLaneJobs =
    POST_SELECTION_FIXED_JOBS + Math.max(0, PRE_SELECTION_FIXED_JOBS - snapshot.ownDemand);
  const decision = decidePoolBudget(config, snapshot, {
    idealShards: MAX_QUEUE_SHARDS,
    minShards: MIN_QUEUE_SHARDS,
    maxShards: MAX_QUEUE_SHARDS,
    fixedLaneJobs,
    maxTwoLaneShards: MAX_TWO_LANE_SHARDS,
    secondLaneCost: SECOND_LANE_COST,
    firstLanePending: true,
  });
  if (decision.degraded) {
    return { maxShards: MAX_TWO_LANE_SHARDS, degradedReason: decision.degradedReason ?? "unknown" };
  }
  // maxTwoLaneShards only informs allowSecondLane. Shards above it must leave room for another lane.
  // Extra own demand can be a lane still starting its fixed jobs, so a shared pool reserves both lanes in full.
  const sharedPool = snapshot.ownDemand > PRE_SELECTION_FIXED_JOBS && snapshot.peerDemand > 0;
  const besideSecondLane =
    decision.availableSlots - (sharedPool ? FIXED_LANE_JOBS : fixedLaneJobs) - SECOND_LANE_COST;
  // The other lane may be selecting now and see the same free slots; its selector's own slot is reused.
  const simultaneousCap =
    snapshot.ownDemand > PRE_SELECTION_FIXED_JOBS
      ? Math.max(
          MIN_QUEUE_SHARDS,
          Math.floor((decision.availableSlots + 1) / 2) - POST_SELECTION_FIXED_JOBS,
        )
      : MAX_QUEUE_SHARDS;
  return {
    maxShards: Math.min(
      decision.recommendedShards,
      simultaneousCap,
      Math.max(MAX_TWO_LANE_SHARDS, besideSecondLane),
    ),
    degradedReason: null,
  };
}

/** Never throws: an unreadable pool gives the static budget and a notice on stderr. */
export async function readQueueShardBudget(
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchPage?: MeasureRunnerPoolOptions["fetch"],
): Promise<number> {
  let reason: string;
  try {
    const config = loadRunnerPoolConfig(configPath);
    const runId = Number(env["GITHUB_RUN_ID"]);
    const snapshot = await measureRunnerPool(config, {
      selfRepo: env["GITHUB_REPOSITORY"] ?? "",
      token: env["GH_TOKEN"] ?? "",
      ...(Number.isSafeInteger(runId) && runId > 0 ? { excludeRunId: runId } : {}),
      ...(fetchPage === undefined ? {} : { fetch: fetchPage }),
    });
    const { maxShards, degradedReason } = decideQueueShards(config, snapshot);
    if (degradedReason === null) {
      console.warn(
        `runner-pool: own=${snapshot.ownDemand} peer=${snapshot.peerDemand} max-shards=${maxShards}`,
      );
      return maxShards;
    }
    const failed = snapshot.selfFailure ?? snapshot.failedPeers[0];
    reason = failed === undefined ? degradedReason : `${failed.repo}: ${failed.reason}`;
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  const hint = reason.endsWith("runs-truncated")
    ? "raise maxRunsPerRepo in .github/runner-pool.json when that repository has more active runs (GitHub also overcounts runs that just finished)"
    : "check GH_TOKEN (actions: read), GITHUB_REPOSITORY and .github/runner-pool.json";
  console.warn(
    `::notice::Runner pool unavailable (${reason.replaceAll(/\s+/gu, " ")}); using the static budget of ${MAX_TWO_LANE_SHARDS} shards. If this repeats, ${hint}.`,
  );
  return MAX_TWO_LANE_SHARDS;
}
