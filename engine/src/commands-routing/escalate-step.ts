import { preference } from "../core/assets.ts";
import * as models from "../reviewer-selection/entry.ts";
import type { Rung } from "./inputs.ts";
import { TIERS } from "./ladder.ts";
import { bestEffort, catalogSkip, EFFORTS, quota } from "./rank.ts";
import { stageOf } from "./reviewer-identity.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

export type Escalation = {
  role: string;
  ref: string;
  cause: string;
  complexity: string;
  risk: string;
  coordination: string;
  implementer: string;
  findings: number | undefined;
  current: Rung;
  approved?: boolean;
  to?: Rung | undefined;
};

const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];

function taskFloor(call: Escalation, host: SelectHost): number {
  const index = COMPLEXITY.indexOf(call.complexity);
  const extra = call.risk === "high" ? 1 : 0;
  const tier =
    call.role === "orchestrator"
      ? (TIERS[Number(call.coordination)] ?? "")
      : `T${Math.min(4, index + 1 + extra * (call.role === "reviewer" ? 2 : 1))}`;
  const floor = models.tierFloors(host.assets).get(tier);
  return typeof floor === "number" ? floor : deferNow("escalation tier floor");
}

function requireDefaults(host: SelectHost, call: Escalation): void {
  const { assets } = host;
  const names = ["approved_emergency", "approved_fast", "quota", "select", "review.repo_transfers"];
  if (call.role === "orchestrator")
    names.push("orchestrator.ladder", "orchestrator.tiers", "orchestrator.max_effort");
  if (names.some((name) => preference(assets, name) !== undefined))
    deferNow("configured escalation policy");
  const pools = assets.get("providers");
  if (
    Array.isArray(pools) &&
    pools.some(
      (pool) =>
        pool instanceof Map &&
        ["max_concurrent", "manual_reset", "tpm_limit"].some((key) => pool.has(key)),
    )
  )
    deferNow("configured escalation quota");
}

type Shown = { rung: string; label: string };

function shown(pair: string, effort: string): Shown {
  const at = pair.indexOf(":");
  const provider = pair.slice(0, at);
  const model = pair.slice(at + 1);
  const separator = provider.includes("/") || model.includes(":") ? ":" : "/";
  return { rung: `${pair}@${effort}`, label: `${provider}${separator}${model} @ ${effort}` };
}

export function effortStep(
  host: SelectHost,
  call: Escalation,
  pairs: readonly string[],
): { here: Shown; to: Shown; score: unknown; pool: string } {
  requireDefaults(host, call);
  const {
    current: { provider, model: mid, effort },
  } = call;
  const { catalog, resolve, now } = host;
  const { assets, poolId } = models.checkedView(host.assets);
  const orchestrator = call.role === "orchestrator";
  const pair = `${provider}:${mid}`;
  const [model] = resolve(mid, false, true);
  if (
    !model ||
    model.get("id") !== mid ||
    !pairs.includes(pair) ||
    poolId(provider) !== provider ||
    pairs.some(
      (candidate) =>
        candidate !== pair &&
        poolId(candidate.split(":")[0] ?? "") === poolId(provider) &&
        resolve(candidate.slice(candidate.indexOf(":") + 1), true, true)[0] === model,
    ) ||
    catalogSkip(model, orchestrator) !== undefined
  )
    deferNow("escalation model route needs Python");
  if (call.role === "reviewer") {
    const author = models.resolveImplementer(catalog, call.implementer);
    if (!author || stageOf(author, model) !== 1) deferNow("reviewer independence needs Python");
  }
  const floor = taskFloor(call, host);
  const avoid = models.avoidMatch(assets, resolve);
  const emergency = models.emergencyEfforts(catalog);
  const pool = poolId(provider);
  const context = { assets, now, resolve, floor, emergency, avoid, paced: false };
  const usable = quota(context, `${pool}:${mid}`, model, () => undefined);
  if (
    !usable ||
    usable.pool.get("id") !== pool ||
    ![undefined, "default"].includes(usable.pool.get("service_tier") as string | undefined)
  )
    deferNow("escalation offer restricted by pool policy");
  const blocked = models.instanceBlocked(usable.pool, emergency, mid, model, resolve);
  const rated = bestEffort(model, blocked, floor, orchestrator ? "high" : undefined);
  const scores = model.get("scores");
  const score = scores instanceof Map ? scores.get(effort) : undefined;
  const step =
    typeof rated === "string" || typeof score !== "number"
      ? undefined
      : rated.rated.find(
          ([next, value]) =>
            EFFORTS.indexOf(next) > EFFORTS.indexOf(effort) && value >= floor && value > score,
        );
  if (!step || !(scores instanceof Map)) deferNow("the next model or unrated rung needs Python");
  const [next, value] = step;
  return {
    here: shown(pair, effort),
    to: shown(pair, next),
    score: models.catalogScalar(scores, next, value),
    pool,
  };
}

function checkApprovedTarget(
  host: SelectHost,
  call: Escalation,
  pairs: readonly string[],
  poolId: (id: string) => string,
) {
  const { current, to } = call;
  if (to === undefined) deferNow("missing approved target");
  const { catalog, resolve } = host;
  const orchestrator = call.role === "orchestrator";
  const curPair = `${current.provider}:${current.model}`;
  const toPair = `${to.provider}:${to.model}`;
  const [mCur] = resolve(current.model, false, true);
  const [mTo] = resolve(to.model, false, true);
  if (
    !mCur ||
    !mTo ||
    mCur.get("id") !== current.model ||
    mTo.get("id") !== to.model ||
    !pairs.includes(curPair) ||
    !pairs.includes(toPair) ||
    poolId(current.provider) !== current.provider ||
    poolId(to.provider) !== to.provider ||
    catalogSkip(mTo, orchestrator) !== undefined ||
    (orchestrator && current.provider !== to.provider)
  )
    deferNow("approved escalation route needs Python");
  if (call.role === "reviewer") {
    const author = models.resolveImplementer(catalog, call.implementer);
    if (!author || stageOf(author, mTo) !== 1) deferNow("reviewer independence needs Python");
  }
  return { current, to, curPair, toPair, mCur, mTo };
}

function checkedApprovedScore(
  mCur: ReturnType<SelectHost["resolve"]>[0],
  mTo: ReturnType<SelectHost["resolve"]>[0],
  current: Rung,
  to: Rung,
): unknown {
  const curScores = mCur?.get("scores");
  const toScores = mTo?.get("scores");
  const curScore = curScores instanceof Map ? curScores.get(current.effort) : undefined;
  const toScore = toScores instanceof Map ? toScores.get(to.effort) : undefined;
  if (
    !(toScores instanceof Map) ||
    typeof toScore !== "number" ||
    (typeof curScore === "number" && toScore <= curScore) ||
    (mTo === mCur && EFFORTS.indexOf(to.effort) <= EFFORTS.indexOf(current.effort))
  )
    deferNow("approved target score or effort needs Python");
  return models.catalogScalar(toScores, to.effort, toScore);
}

/** Validate an explicitly approved `--to provider:model@effort` escalation target. */
export function approvedStep(
  host: SelectHost,
  call: Escalation,
  pairs: readonly string[],
): { here: Shown; to: Shown; score: unknown; pool: string } {
  requireDefaults(host, call);
  const { catalog, resolve, now } = host;
  const { assets, poolId } = models.checkedView(host.assets);
  const { current, to, curPair, toPair, mCur, mTo } = checkApprovedTarget(
    host,
    call,
    pairs,
    poolId,
  );
  const score = checkedApprovedScore(mCur, mTo, current, to);
  const floor = taskFloor(call, host);
  const avoid = models.avoidMatch(assets, resolve);
  const emergency = models.emergencyEfforts(catalog);
  const pool = poolId(to.provider);
  const context = { assets, now, resolve, floor, emergency, avoid, paced: false };
  const usable = quota(context, `${pool}:${to.model}`, mTo, () => undefined);
  if (
    !usable ||
    usable.pool.get("id") !== pool ||
    ![undefined, "default"].includes(usable.pool.get("service_tier") as string | undefined)
  )
    deferNow("approved escalation offer restricted by pool policy");
  const blocked = models.instanceBlocked(usable.pool, emergency, to.model, mTo, resolve);
  if (blocked.has(to.effort)) deferNow("approved target effort blocked");
  return { here: shown(curPair, current.effort), to: shown(toPair, to.effort), score, pool };
}

export function guardHistory(host: SelectHost, call: Escalation): number {
  const { assets, rows } = host;
  const cap = preference(
    assets,
    call.role === "orchestrator" ? "orchestrator.max_escalations" : "escalation.max",
  ) as number | undefined;
  const threshold =
    preference(
      assets,
      call.role === "orchestrator" ? "orchestrator.unflagged_findings" : "escalation.findings",
    ) ?? 3;
  if (
    call.cause === "findings" &&
    (typeof threshold !== "number" ||
      !Number.isSafeInteger(threshold) ||
      threshold < 1 ||
      (call.findings ?? 0) < threshold)
  )
    deferNow("escalation findings need Python");
  if (
    rows.some(
      (row) =>
        ["capacity", "escalate", "review-cap", "identity-correction"].includes(
          row.event as string,
        ) ||
        (row.event === "review-round" && row.cap_decision !== undefined) ||
        (call.role === "implementer" &&
          call.cause === "status" &&
          row.event === "complete" &&
          row.outcome !== "ok" &&
          row.outcome !== "rework"),
    )
  )
    deferNow("escalation history needs Python");
  return cap ?? 2;
}
