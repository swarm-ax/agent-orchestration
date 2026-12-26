// Cut 3 of the reviewer `select`: the pick over the real pools `loadSelectHost` reads, when a
// reviewer meets the tier. Everything Python would answer otherwise defers by name. Reads only.

import { strip, type YamlMap } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { cooled } from "./history.ts";
import {
  before,
  bestEffort,
  catalogSkip,
  COSTS,
  dispatchRef,
  EFFORTS,
  POLICIES,
  quota,
  type Context,
  type Row,
  type Scan,
} from "./rank.ts";
import { stageOf, supersede } from "./reviewer-identity.ts";
import { nextReset, pacing, partitions } from "./reviewer-pacing.ts";
import { requireDefaults, scores, spendsSpare, viewed, type View } from "./reviewer-view.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

type Model = models.CatalogModel;

export type RankCall = {
  available: readonly string[];
  discovery?: readonly string[];
  implementer: string;
  complexity: string;
  risk: string;
  coordination?: string;
  untracked?: boolean;
};

/**
 * Cut 6 records it. `candidates` and `scoreBreakdown` list the rungs that meet the tier, the chosen
 * one first. A chosen offer with a tier advisory of its own defers, so `notes` hold none.
 */
export type { CrossFamilyC6Context } from "../host/discovery-c6.ts";
export { reviewerItemC6 } from "./select-c6.ts";
export type Pick = {
  stage: 1 | 2 | 3;
  pair: string;
  poolId: string;
  catalogId: string;
  effort: string;
  rung: string;
  serviceTier: "default";
  candidates: string[];
  scoreBreakdown: ReturnType<typeof scores>;
  provisional: boolean;
  quotaReasonMask: Map<string, number>;
  followup?: { needs: string };
  notes: string[];
  action: string;
  hasCooldown?: boolean;
};

const QUOTABLE = pythonRegex(String.raw`^[A-Za-z0-9_-]{1,40}\Z`);
/** `selection_exclusions` lists every reason, counted or not. */
export const REASONS = ["exhausted", "capacity", "capped", "over_pace"];
const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];

export type Scanned = Scan & {
  excluded: Map<string, Set<string>>;
  surplus: { pair: string; provider: string; surplus: number }[];
  /** Skipped-grant notes, in the order Python first reads each. */
  granted: Set<string>;
};

type Ranking = {
  context: Context;
  author?: Model | undefined;
  highRisk: boolean;
  previewGrants?: PreviewGrant[] | undefined;
  untracked?: boolean;
  grants: ReturnType<typeof requireDefaults>;
  shared: View["shared"];
};

/** The reason a skip note stands for, when Python counts the pool as excluded for it. */
function exclusion(reason: string): string | undefined {
  if (reason.startsWith("capacity backoff")) return "capacity";
  const counted =
    reason === "provider exhausted" ||
    reason.startsWith("model individually exhausted") ||
    (reason.startsWith("group ") && reason.endsWith(" exhausted"));
  return counted ? "exhausted" : undefined;
}

type Excluded = {
  pool: YamlMap;
  provider: string;
  mid: string;
  found: Model | undefined;
  reason: string;
};

/** `note_exclusion`: a pool, or one of its separate quota groups. */
function exclude(scan: Scanned, category: string, offer: Excluded): void {
  const { pool, provider, mid, found, reason } = offer;
  if (pool.get("manual_reset") === true) deferNow("a manual reset may be offered");
  let group: unknown = null;
  if (reason !== "provider exhausted" && partitions(pool)) {
    const own = models.modelGroup(pool, mid, found);
    const readings = ["status", "used_percent", "window", "windows", "exhausted_until"];
    const carrier =
      own !== undefined &&
      models.truthy(own.get("exhausted_models")) &&
      !readings.some((key) => own.has(key));
    group = carrier && !own.has("resets_at") ? null : (own?.get("name") ?? null);
  }
  const named = pool.get("id");
  const id = (typeof named === "string" ? named : provider).toLowerCase();
  const seen = scan.excluded.get(category) ?? new Set<string>();
  scan.excluded.set(category, seen.add(JSON.stringify([id, group])));
}

type Sorted = {
  group: YamlMap | undefined;
  policy: string;
  state: string;
  nearFloor: boolean;
  cost: number;
  best: { effort: string; score: number };
};

/** `_precedence_key` with no adjustment, which only calibration or `quota.pacing: on` adds. */
function precedence(context: Context, found: Model, pool: YamlMap, offer: Sorted): number[] {
  const { group, policy, state, nearFloor, cost, best } = offer;
  const low = state === "low" && context.paced && pool.get("manual_reset") !== true;
  const weak = context.paced && (found.get("confidence") === "low" || nearFloor);
  const ending = models.modelPolicy(pool, "", undefined, group, context.avoid) === "ending";
  // ui, family, low quota, weak, policy, evidence, expiring, cost, effort, reset, superseded, score.
  const key = [0, 0, Number(low), Number(weak), POLICIES.indexOf(policy), 0, 1, cost];
  key.push(EFFORTS.indexOf(best.effort), nextReset(pool, group, ending, context.now), 0);
  key.push(best.score);
  return key;
}

type Eligible = NonNullable<ReturnType<typeof quota>> & {
  provider: string;
  mid: string;
  found: Model;
  /** The emergency efforts no grant covers. */
  emergency: ReadonlySet<string | null>;
};

type PreviewGrant = { model: Model; notes: string[] };

function grantNotes(ranking: Ranking, found: Model | undefined, excluded: boolean): string[] {
  if (found === undefined) return [];
  const notes = ranking.grants.skipped(found.get("id") as string);
  if (excluded && notes.length > 0) ranking.previewGrants?.push({ model: found, notes });
  return notes;
}

/** The offer when its author, route, pool and catalog entry allow a review; else its skip note. */
function eligible(ranking: Ranking, scan: Scanned, pair: string): Eligible | undefined {
  const { context, author, grants } = ranking;
  const provider = pair.slice(0, pair.indexOf(":"));
  const mid = pair.slice(provider.length + 1);
  const routed = ranking.shared(pair);
  const account = routed.slice(0, routed.indexOf(":"));
  const [found, ambiguous] = context.resolve(mid, true, true);
  const suffixOnly = found !== undefined && context.resolve(mid, false, true)[0] === undefined;
  const pool = models.providerState(context.assets, account, context.now).pool;
  if (ambiguous || (suffixOnly && pool.size === 0)) deferNow("model route needs Python");
  if (author !== undefined && found !== undefined && stageOf(author, found) === undefined) {
    // Python's reset preview counts a pool's offers whoever wrote the work.
    if (pool.get("manual_reset") === true) deferNow("a manual reset may be offered");
    return;
  }
  const note = (reason: string): undefined => {
    scan.notes.push([pair, reason]);
    const category = exclusion(reason);
    if (category !== undefined)
      exclude(scan, category, { pool, provider: account, mid, found, reason });
  };
  const offer = quota(context, routed, found, note);
  const skippedGrants = grantNotes(ranking, found, offer === undefined);
  if (offer === undefined) return;
  for (const one of skippedGrants) scan.granted.add(one);
  const pooled = (spelled: string): string => {
    const routedPool = ranking.shared(`${spelled}:`).slice(0, -1);
    const id = models.providerState(context.assets, routedPool, context.now).pool.get("id");
    return typeof id === "string" ? id : routedPool;
  };
  const granting = found === undefined ? undefined : grants.access(found, account, pooled);
  const skipped = catalogSkip(found, context.ladderCap !== undefined, granting?.allowed);
  if (found === undefined || granting === undefined || skipped !== undefined)
    return note(skipped ?? "");
  return { provider, mid, found, emergency: granting.blocked, ...offer };
}

export function consider(ranking: Ranking, scan: Scanned, pair: string): void {
  const { context, highRisk } = ranking;
  const offer = eligible(ranking, scan, pair);
  if (offer === undefined) return;
  const { provider, mid, found, pool, group, state } = offer;

  if (ranking.untracked !== true && ranking.author === undefined) {
    if (state !== "ok") deferNow("implementer quota status");
    if (pool.has("id") && pool.get("id") !== provider) deferNow("implementer calibration pool");
  }
  const spare = spendsSpare(context.assets, pool);
  const cost = COSTS.indexOf(found.get("cost") as string);
  if (cost < 0) deferNow("model cost");
  const blocked = models.instanceBlocked(pool, offer.emergency, mid, found, context.resolve);
  const best = bestEffort(found, blocked, context.floor, context.ladderCap);
  if (typeof best === "string") {
    scan.notes.push([pair, best]);
    return;
  }
  const policy = models.modelPolicy(pool, mid, found, group, context.avoid);
  const nearFloor = best.top < context.floor + 3;
  const spends = spare && found.get("cost") !== "emergency" && !context.emergency.has(best.effort);
  const read = pacing(pool, group, context.now, { highRisk, policy, spends });
  if (read.over && context.paced && (policy === "normal" || policy === "preserve"))
    deferNow("over pace");
  const key = precedence(context, found, pool, { group, policy, state, nearFloor, cost, best });
  const id = found.get("id") as string;
  const { effort, rated } = best;
  const calibration = {
    pool: ranking.shared(pair).split(":")[0] ?? provider,
    surplus: 0,
    emergency: found.get("cost") === "emergency" || context.emergency.has(effort),
  };
  scan.rows.push({ pair, provider, model: found, id, ...calibration, effort, rated, key });
  scan.surplus.push({ pair, provider, surplus: read.surplus });
}

/** `quota_pacing.advisory`: the offer with the most spare capacity, when that is a lot. */
export function spareAdvisory(scan: Scanned): string[] {
  let best: Scanned["surplus"][number] | undefined;
  for (const one of scan.surplus) {
    const more = best === undefined || one.surplus > best.surplus;
    if (more || (one.surplus === best?.surplus && one.pair > best.pair)) best = one;
  }
  if (best === undefined || best.surplus < 1.25) return [];
  if (!QUOTABLE.test(best.provider)) deferNow("a provider name to quote");
  return [
    `advisory: quota pacing projects spare quota in ${best.provider} near reset. ` +
      "Consider an owner-approved temporary grant before using premium capacity.",
  ];
}

export const rungOf = (row: Row): string =>
  `${row.provider}:${strip(row.pair.slice(row.pair.indexOf(":") + 1))}@${row.effort}`;

function sameFamily(stage: 1 | 2 | 3, native: boolean, rt: string): string[] {
  if (stage === 2 && !native)
    return [
      `[note] same-family review: no different-family candidate meets ${rt}; using a different model with fresh context.`,
    ];
  if (stage !== 3) return [];
  const because = native ? "" : `no other model meets ${rt}; `;
  return [
    `[note] same-family review (same-model, fresh context): ${because}using the implementer's model in a fresh context.`,
  ];
}

function scanItemOffers(call: RankCall, host: SelectHost, implementing: boolean) {
  const { catalog, resolve, now } = host;
  const { assets: given, shared, poolId, rows } = viewed(host.assets, host.rows);
  models.checkView(given);
  const grants = requireDefaults(
    given,
    catalog,
    { complexity: call.complexity, risk: call.risk },
    call.untracked,
  );
  const assets = cooled(given, rows, resolve, now);
  const hasCooldown = assets !== given;
  const author = implementing ? undefined : models.resolveImplementer(catalog, call.implementer);
  if (!implementing && author === undefined) return deferNow("unknown implementer");
  const bump = call.risk === "high" ? 1 : 0;
  const base = Math.min(4, COMPLEXITY.indexOf(call.complexity) + 1 + bump);
  const rt =
    call.coordination !== undefined
      ? `T${Number(call.coordination) + 1}`
      : `T${Math.min(4, base + (implementing ? 0 : bump))}`;
  const floors = models.tierFloors(assets);
  const floor = Number(floors.get(rt));
  const context: Context = {
    ...(call.coordination !== undefined ? { ladderCap: "high" } : {}),
    assets,
    floor,
    paced: floor >= Number(floors.get("T3")),
    resolve,
    now,
    emergency: models.emergencyEfforts(catalog),
    avoid: models.avoidMatch(assets, resolve),
    author,
  };
  const granted = grants.resetNotes(call.available, shared, resolve);
  if (author !== undefined)
    for (const line of grants.skipped(author.get("id") as string)) granted.add(line);
  const scan: Scanned = { rows: [], notes: [], excluded: new Map(), surplus: [], granted };
  const previewGrants: PreviewGrant[] = [];
  const ranking = {
    context,
    author,
    highRisk: call.risk === "high" || rt === "T4",
    previewGrants: implementing && call.risk === "high" ? previewGrants : undefined,
    untracked: call.untracked === true,
    grants,
    shared,
  };
  for (const pair of call.available) consider(ranking, scan, pair);
  if (scan.granted.size > 10) deferNow("a capped note list");
  const meet = [...scan.rows];
  if (new Set(meet.map((row) => `${row.provider}\n${row.id}`)).size !== meet.length)
    deferNow("two routes to one model");
  return {
    author,
    shared,
    poolId,
    grants,
    assets,
    rt,
    hasCooldown,
    scan,
    meet,
    previewGrants,
    rows,
    floor,
  };
}

export function implementerOffers(
  call: RankCall,
  host: SelectHost,
): ReturnType<typeof scanItemOffers> {
  return scanItemOffers(call, host, true);
}

function rank(call: RankCall, host: SelectHost): Pick {
  const { catalog, now } = host;
  const { author, shared, assets, rt, hasCooldown, scan, meet } = scanItemOffers(call, host, false);
  if (author === undefined) return deferNow("unknown implementer");
  supersede(catalog, meet);
  const sorted = [...meet].sort((a, b) => before(a.key, b.key));
  for (const stage of [1, 2, 3] as const) {
    const row = sorted.find((one) => stageOf(author, one.model) === stage);
    if (row === undefined) continue;
    if (row.key[4] === POLICIES.indexOf("preserve")) deferNow("a reserve pick");
    const exposed = models.exposedModels(
      catalog,
      assets,
      (call.discovery ?? call.available).map(shared),
    );
    const native = models.families(exposed).size === 1;
    const rated = [row, ...meet].map((one) => {
      const capability = one.rated.find((pair) => pair[0] === one.effort)?.[1] ?? 0;
      return [rungOf(one), capability] as const;
    });
    const scoreBreakdown = scores(rated, host.plansDir);
    const mask = new Map<string, number>();
    for (const reason of REASONS) mask.set(reason, scan.excluded.get(reason)?.size ?? 0);
    const fresh = stage === 1 ? "" : "; use a fresh review context";
    const account = shared(row.pair).slice(0, shared(row.pair).indexOf(":"));
    const id = models.providerState(assets, account, now).pool.get("id");
    return {
      stage,
      pair: row.pair,
      poolId: typeof id === "string" ? id : account,
      catalogId: row.id,
      effort: row.effort,
      rung: rungOf(row),
      serviceTier: "default",
      candidates: [...scoreBreakdown.keys()],
      scoreBreakdown,
      provisional: false,
      quotaReasonMask: mask,
      notes: [...spareAdvisory(scan), ...sameFamily(stage, native, rt), ...scan.granted],
      action: `dispatch reviewer ${dispatchRef(row)} now${fresh}`,
      ...(hasCooldown ? { hasCooldown } : {}),
    };
  }
  return deferNow("no reviewer meets the tier");
}

export function rankReviewer(call: RankCall, host: SelectHost): Pick {
  try {
    return rank(call, host);
  } catch (error) {
    if (error instanceof models.Defer) return deferNow(error.message);
    throw error;
  }
}

export function orderOffers(catalog: models.Catalog, rows: Row[]): void {
  supersede(catalog, rows);
  rows.sort((a, b) => before(a.key, b.key));
}
