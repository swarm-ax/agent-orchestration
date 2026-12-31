// The model ranking `escalate` reads, with quota pacing and the lock notes Python prints.
import type { YamlMap } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { requireDefaultTier, type Escalation, type EscalationHost } from "./escalate-step.ts";
import { attach, bands, compareOffers, paceAdvice, penalize, spareAdvisory } from "./pace-order.ts";
import { COSTS, precedence, rank, type Context, type Row, type Scan } from "./rank.ts";
import { supersede } from "./reviewer-identity.ts";
import { pacing, type Pacing } from "./reviewer-pacing.ts";
import { deferNow } from "./types.ts";

type ModelContext = Context & {
  /** Each offer's reading, under the sort key it was given. */
  reads: Map<number[], { read: Pacing; state: string; policy: string }>;
};

export function modelRank(call: Escalation, context: Context): ModelContext {
  const paced = context.floor >= Number(models.tierFloors(context.assets).get("T3"));
  const highRisk =
    call.risk === "high" ||
    call.complexity === "frontier" ||
    (call.role === "orchestrator" &&
      (call.complexity === "" || call.risk === "") &&
      context.floor === models.tierFloors(context.assets).get("T4"));
  const task = { ...context, paced };
  const reads: ModelContext["reads"] = new Map();
  return {
    ...task,
    reads,
    orderKey: ({ pool, group, state }, model, best, policy) => {
      requireDefaultTier(task.assets, pool);
      const spends = model.get("cost") !== "emergency" && !task.emergency.has(best.effort);
      const read = pacing(pool, group, task.now, { highRisk, policy, spends }, task.assets);
      const cost = COSTS.indexOf(model.get("cost") as string);
      const key = precedence(task, model, pool, {
        group,
        policy,
        state,
        nearFloor: best.top < task.floor + 3,
        cost,
        best,
      });
      reads.set(key, { read, state, policy });
      return key;
    },
  };
}

/** The ranked offers with quota pacing applied, and the advisories Python notes about it. */
export function rankModels(
  host: EscalationHost,
  context: ModelContext,
  pairs: readonly string[],
): Scan & { advice: string[] } {
  const paced: Scan = { rows: [], notes: [] };
  let advice: string[] = [];
  // Python never lowers an effort in a ranking without a floor.
  const floor = context.floor > 0 ? (context.taskFloor ?? context.floor) : Infinity;
  const order = (rows: Row[]) => {
    supersede(host.catalog, rows);
    rows.sort((a, b) => {
      const score = context.top === true ? (b.key[11] ?? 0) - (a.key[11] ?? 0) : 0;
      return score || compareOffers(a, b);
    });
    return rows[0];
  };
  const scan = rank(context, pairs, (rows) => {
    for (const row of rows) {
      const found = context.reads.get(row.key) ?? deferNow("an offer without a quota reading");
      attach(paced, row, found.read, found.state, found.policy, context.paced, floor);
    }
    penalize(paced.rows);
    const offered = [...paced.rows];
    order(paced.rows);
    if (context.top === true && paced.rows.some((row) => row.surplus > 0))
      deferNow("escalation quota pacing needs Python");
    bands(paced.rows, context.assets);
    advice = [...paceAdvice(offered, paced.rows[0], order), ...spareAdvisory(paced)];
    rows.splice(0, rows.length, ...paced.rows);
  });
  const at = ([pair]: Scan["notes"][number]) => pairs.indexOf(pair);
  return { ...scan, notes: [...scan.notes, ...paced.notes].sort((a, b) => at(a) - at(b)), advice };
}

const UTC = pythonRegex(String.raw`(?:Z|\+00:00)\Z`);

/** Python prints a model's lock in the offset it was written with; the shared note uses UTC. */
export function requireUtcLock(mid: string, model: models.CatalogModel, pool: YamlMap): void {
  const locks = models.modelGroup(pool, mid, model)?.get("exhausted_models");
  if (!(locks instanceof Map)) return;
  if ([...locks.values()].some((end) => typeof end !== "string" || !UTC.test(end)))
    deferNow("a model lock ends at another offset");
}

/** The same, for each offer whose note names its lock. */
export function requireUtcNotes(host: EscalationHost, notes: Scan["notes"]): void {
  for (const [pair, reason] of notes) {
    if (!reason.startsWith("model individually exhausted")) continue;
    const cut = pair.indexOf(":");
    const mid = pair.slice(cut + 1);
    const [model] = host.resolve(mid, true, true);
    const poolId = host.view.poolId(pair.slice(0, cut));
    const { pool } = models.providerState(host.view.assets, poolId, host.now);
    requireUtcLock(mid, model ?? deferNow("a model lock note needs Python"), pool);
  }
}
