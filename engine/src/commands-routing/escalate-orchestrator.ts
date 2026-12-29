import { preference } from "../core/assets.ts";
import { strip, type YamlValue } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import {
  emergencyAnswer,
  emergencyPace,
  emergencyProposal,
  findEmergency,
  noEscalation,
} from "./escalate-fallback.ts";
import { modelRank, rankModels, requireUtcNotes } from "./escalate-rank.ts";
import {
  canonicalRung,
  matchOffer,
  nextEffort,
  offerContext,
  rungScore,
  stepTo,
  type Current,
  type Escalation,
  type EscalationHost,
  type Step,
} from "./escalate-step.ts";
import { parseRung } from "./inputs.ts";
import { coordinatorApproval, escalationCoordinator } from "./ladder-coordinator.ts";
import { EFFORTS, noteLines, rank, type Context, type Row, type Scan } from "./rank.ts";
import { action, deferNow, finish, handled, type RoutingEnv } from "./types.ts";

type LadderContext = Context & { ladderCap: string };
type Candidate = { row: Row; effort: string; score: number };
const tiers = ["T1", "T2", "T3", "T4"];
const stage = () => 1;

function ladderPolicy(host: EscalationHost, call: Escalation) {
  const configured = preference(host.assets, "orchestrator.tiers");
  const cap = preference(host.assets, "orchestrator.max_effort");
  const ladder = preference(host.assets, "orchestrator.ladder");
  let tier = tiers[Number(call.coordination)] ?? "";
  if (configured instanceof Map) {
    configured.forEach((value, key) => {
      if (strip(key) === call.coordination && typeof value === "string" && tiers.includes(value))
        tier = value;
    });
  }
  const ladderCap = typeof cap === "string" && EFFORTS.slice(0, 4).includes(cap) ? cap : "high";
  const floor = models.tierFloors(host.assets).get(tier);
  if (typeof floor !== "number") deferNow("escalation tier floor");
  const context: LadderContext = { ...offerContext(host, call), floor, ladderCap };
  return { tier, context, ladder: Array.isArray(ladder) ? ladder : [] };
}

function discovery(context: LadderContext, pairs: readonly string[], includeEmergency = false) {
  return rank(
    {
      ...context,
      floor: 0,
      top: true,
      includeEmergency,
      emergency: includeEmergency ? new Set() : context.emergency,
      orderKey: () => [],
    },
    pairs,
    () => undefined,
  );
}

function sameProvider(provider: string, route: Current): boolean {
  return models.norm(provider) === models.norm(route.rung.provider);
}

function higherEffort(route: Current, effort: string): boolean {
  return EFFORTS.indexOf(effort) > EFFORTS.indexOf(route.rung.effort);
}

function configuredRung(
  item: YamlValue,
  {
    pairs,
    context,
    tier,
    scan,
  }: {
    pairs: readonly string[];
    context: LadderContext;
    tier: string;
    scan: Scan;
  },
): Candidate | string {
  if (typeof item !== "string" || !item.includes(":"))
    return "invalid configured provider:model@effort rung";
  const parsed = parseRung(item);
  if (parsed === undefined) return "invalid configured provider:model@effort rung";
  const { pair, ambiguous } = matchOffer(pairs, context.resolve, parsed);
  if (pair === undefined)
    return ambiguous ? "configured rung is ambiguous" : "configured rung is not in --available";
  const row = scan.rows.find((entry) => entry.pair === pair);
  if (row === undefined) {
    const reason = scan.notes.find(([name]) => name === pair)?.[1] ?? "not usable";
    return `${item}: ${reason}`;
  }
  const { effort } = parsed;
  const mid = pair.slice(pair.indexOf(":") + 1);
  const { pool } = models.providerState(context.assets, row.provider, context.now);
  const blocked = models.instanceBlocked(pool, context.emergency, mid, row.model, context.resolve);
  if (blocked.has(effort) || EFFORTS.indexOf(effort) > EFFORTS.indexOf(context.ladderCap))
    return `${item}: effort ${effort} exceeds max_effort ${context.ladderCap}`;
  const score = rungScore(row.model, effort);
  if (score.value === undefined) return `${item}: effort ${effort} is not rated`;
  if (score.value < context.floor)
    return `${item}: score ${String(score.raw)} below ${tier} floor ${context.floor}`;
  return { row, effort, score: score.value };
}

function automatic(
  host: EscalationHost,
  call: Escalation,
  route: Current,
  usable: Scan,
  context: LadderContext,
  pairs: readonly string[],
  score: number | undefined,
) {
  const current = usable.rows.find((row) => row.pair === route.pair);
  const next =
    current &&
    nextEffort(current.rated, EFFORTS.indexOf(route.rung.effort) + 1, context.floor, score);
  if (current && next !== undefined) return { hit: { row: current, effort: next }, scan: usable };
  if (score === undefined) return { scan: usable };
  const scan = rankModels(host, modelRank(call, context), pairs);
  const up = scan.rows.flatMap((row) => {
    if (sameProvider(row.provider, route) && row.model === route.model) return [];
    const effort = nextEffort(row.rated, 0, context.floor, score);
    return effort === undefined ? [] : [{ row, effort }];
  });
  return { hit: up.find(({ row }) => sameProvider(row.provider, route)) ?? up[0], scan };
}

function switchPrompt(host: EscalationHost, env: RoutingEnv, { to }: Step): never {
  const target = escalationCoordinator(host, env);
  const rung = canonicalRung(host, to.rung);
  const prompt =
    target !== undefined
      ? coordinatorApproval(
          target,
          `approve provider switch to ${to.label}`,
          "stay on the current provider",
        ) + `; after approval rerun escalate --approved --to ${rung}`
      : `ask the user once before switching the orchestrator's provider to ${to.label} (phase boundary only); once approved, rerun this escalate with --approved --to ${rung}`;
  if (!host.journal.verify()) deferNow("escalation inputs changed");
  return finish(handled(3, [action(prompt)]));
}

function decision(
  host: EscalationHost,
  call: Escalation,
  route: Current,
  pairs: readonly string[],
  env: RoutingEnv,
): Step {
  const { context, tier, ladder } = ladderPolicy(host, call);
  const score = rungScore(route.model, route.rung.effort).value;
  const usable = discovery(context, pairs);
  requireUtcNotes(host, usable.notes);
  const configured =
    score === undefined
      ? []
      : ladder.map((item) => configuredRung(item, { pairs, context, tier, scan: usable }));
  const surviving = configured.filter((item) => typeof item !== "string");
  const { hit, scan } =
    surviving.length === 0
      ? automatic(host, call, route, usable, context, pairs, score)
      : {
          hit:
            surviving.find(
              ({ row, effort, score: value }) =>
                sameProvider(row.provider, route) &&
                value > (score ?? Infinity) &&
                (row.model !== route.model || higherEffort(route, effort)),
            ) ??
            surviving.find(
              ({ row, score: value }) =>
                !sameProvider(row.provider, route) && value > (score ?? Infinity),
            ),
          scan: { rows: [], notes: [] },
        };
  if (hit && sameProvider(hit.row.provider, route))
    return stepTo(host, hit.row.pair, hit.row.model, hit.effort);

  const pace = emergencyPace(host, call, context, pairs, stage);
  const emergency = (offered: readonly string[]) => {
    if (score === undefined) return undefined;
    if (ladder.length === 0) return findEmergency(context, route, offered, score, stage, pace);
    const included = { ...context, emergency: new Set<string | null>() };
    const emergencyScan = discovery(included, offered, true);
    for (const item of ladder) {
      const rung = configuredRung(item, {
        pairs: offered,
        context: included,
        tier,
        scan: emergencyScan,
      });
      if (typeof rung === "string") continue;
      const { pair } = rung.row;
      const proposal = emergencyProposal(context, route, pair, score, stage, pace, rung.effort);
      if (proposal) return proposal;
    }
    return undefined;
  };
  if (call.cause === "findings" && score !== undefined) {
    const own = pairs.filter((pair) => sameProvider(pair.slice(0, pair.indexOf(":")), route));
    const proposal = emergency(own);
    if (proposal) return emergencyAnswer(host, env, proposal);
    if (!host.journal.verify()) deferNow("escalation inputs changed");
    return finish(
      handled(0, [
        ...noteLines([], pace.skipped),
        action(
          `no same-provider rung above ${route.label}: continue on it (the findings trigger asks for a provider switch only when the user requests one)`,
        ),
      ]),
    );
  }
  if (hit) return switchPrompt(host, env, stepTo(host, hit.row.pair, hit.row.model, hit.effort));
  const notes = surviving.length > 0 ? configured.filter((item) => typeof item === "string") : [];
  return noEscalation(host, call, route, context, pairs, scan, score, stage, env, {
    notes,
    pace,
    emergency: () => emergency(pairs),
  });
}

export function orchestratorStep(
  host: EscalationHost,
  call: Escalation,
  route: Current,
  pairs: readonly string[],
  env: RoutingEnv,
): Step {
  for (const pair of pairs) {
    const cut = pair.indexOf(":");
    const provider = pair.slice(0, cut);
    const mid = pair.slice(cut + 1);
    if (host.view.poolId(provider) !== provider || mid !== strip(mid))
      deferNow("escalation model route needs Python");
  }
  return decision(host, call, route, pairs, env);
}
