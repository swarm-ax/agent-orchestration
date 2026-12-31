import {
  attach,
  bands,
  compareOffers,
  paceAdvice,
  penalize,
  reserveNotes,
  spareAdvisory,
} from "./pace-order.ts";
export { spareAdvisory, paceAdvice, bands, penalize };
// Cut 3 of the reviewer `select`: the pick over the real pools `loadSelectHost` reads, when a
// reviewer meets the tier. Everything Python would answer otherwise defers by name. Reads only.

import { strip, type YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { cooled } from "./history.ts";
import {
  noteLines,
  bestEffort,
  catalogSkip,
  COSTS,
  dispatchRef,
  precedence,
  quota,
  type Context,
  type RankServiceTier,
  type Row,
  type Scan,
} from "./rank.ts";
import { requireOneRoute, sameFamily, stageOf, supersede } from "./reviewer-identity.ts";
export { sameFamily, reserveNotes, requireOneRoute };
export { requireDefaults, viewed };
import { paceMissing, pacing, partitions, requireNoResetPreview } from "./reviewer-pacing.ts";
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
  taskFloor?: number;
  untracked?: boolean;
  /** Ends the command for an `--implementer` outside the catalog; returns to leave it to Python. */
  onUnknownImplementer?: () => void;
  /** Set by `select`: `launch`, `defer` and `exhaust` leave what only it answers to Python. */
  forSelect?: boolean;
  serviceTier?: RankServiceTier;
  unreadableOffer?: Context["unreadableOffer"];
  /** Only ranking-context notes survive replacement of the baseline pick. */
  overrideBaseline?: boolean;
  /** Ends the command when no offer meets the tier; returns to leave the answer to Python. */
  onEmpty?: (offers: ReturnType<typeof scanItemOffers>) => void;
  /** `launch`'s configured orchestrator tier and effort cap, and a floor override. */
  ladder?: { tier: string; cap: string; floor?: number | undefined };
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
  serviceTier: NonNullable<Row["serviceTier"]>["name"];
  candidates: string[];
  scoreBreakdown: ReturnType<typeof scores>;
  provisional: boolean;
  quotaReasonMask: Map<string, number>;
  followup?: { needs: string };
  notes: string[];
  action: string;
  hasCooldown?: boolean;
  hasSkipNotes?: boolean;
};

/** `selection_exclusions` lists every reason, counted or not. */
export const REASONS = ["exhausted", "capacity", "capped", "over_pace"];
const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];

export type Scanned = Scan & {
  excluded: Map<string, Set<string>>;

  /** Skipped-grant notes, in the order Python first reads each. */
  granted: Set<string>;
};

type Ranking = {
  context: Context;
  author?: Model | undefined;
  highRisk: boolean;
  previewGrants?: PreviewGrant[] | undefined;
  untracked?: boolean;
  forSelect?: boolean | undefined;
  grants: ReturnType<typeof requireDefaults>;
  serviceTier?: RankServiceTier | undefined;
  shared: View["shared"];
  poolId: View["poolId"];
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
  const [resolved, ambiguous] = context.resolve(mid, true, true);
  const suffix = resolved !== undefined && context.resolve(mid, false, true)[0] === undefined;
  const { pool, status } = models.providerState(context.assets, account, context.now);
  // A suffix-only match needs a configured pool.
  const unpooled = suffix && pool.size === 0;
  if ((unpooled || ambiguous) && ranking.forSelect !== true) deferNow("model route needs Python");
  const found = unpooled ? undefined : resolved;
  requireNoResetPreview(pool, status, mid, found, context.now);
  if (author !== undefined && found !== undefined && stageOf(author, found) === undefined) return;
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
  const granting = found === undefined ? undefined : grants.access(found, account, ranking.poolId);
  const skipped = catalogSkip(found, context.ladderCap !== undefined, granting?.allowed);
  if (unpooled)
    return note("vendor-qualified route requires a pool; declare the provider in assets.yaml");
  if (ambiguous) return note("ambiguous catalog model; use an unambiguous catalog id or alias");
  if (found === undefined || granting === undefined || skipped !== undefined)
    return note(skipped ?? "");
  return { provider, mid, found, emergency: granting.blocked, ...offer };
}

export function consider(ranking: Ranking, scan: Scanned, pair: string): void {
  const { context, highRisk } = ranking;
  const offer = eligible(ranking, scan, pair);
  if (offer === undefined) return;
  const { provider, mid, found, pool, group, state } = offer;
  const legacySpare = ranking.serviceTier === undefined && spendsSpare(context.assets, pool);
  const cost = COSTS.indexOf(found.get("cost") as string);
  if (cost < 0) deferNow("model cost");
  const blocked = models.instanceBlocked(pool, offer.emergency, mid, found, context.resolve);
  const best = bestEffort(found, blocked, context.floor, context.ladderCap);
  if (typeof best === "string") {
    scan.notes.push([pair, best]);
    return;
  }
  const serviceTier = ranking.serviceTier?.(pool, found, provider, ranking.poolId, scan.granted);
  const spare = serviceTier === undefined ? legacySpare : serviceTier.name === "default";
  const policy = models.modelPolicy(pool, mid, found, group, context.avoid);
  const nearFloor = best.top < context.floor + 3;
  const spends = spare && found.get("cost") !== "emergency" && !context.emergency.has(best.effort);
  const read = pacing(pool, group, context.now, { highRisk, policy, spends }, context.assets);
  const key = precedence(context, found, pool, { group, policy, state, nearFloor, cost, best });
  const id = found.get("id") as string;
  const { effort, rated } = best;
  const calibration = {
    pool: ranking.poolId(provider),
    surplus: 0,
    emergency: found.get("cost") === "emergency" || context.emergency.has(effort),
  };
  attach(
    scan,
    {
      pair,
      provider,
      model: found,
      id,
      ...calibration,
      effort,
      rated,
      blocked,
      key,
      serviceTier,
      paceMissing: paceMissing(pool, group, context.now),
    },
    read,
    state,
    policy,
    context.paced,
    context.taskFloor ?? context.floor,
    () => exclude(scan, "over_pace", { pool, provider, mid, found, reason: "over pace" }),
  );
}

export const rungOf = (row: Row): string =>
  `${row.provider}:${strip(row.pair.slice(row.pair.indexOf(":") + 1))}@${row.effort}`;

function rankContext(
  call: RankCall,
  host: SelectHost,
  assets: Context["assets"],
  author: Context["author"],
  implementing: boolean,
) {
  const { catalog, resolve, now } = host;
  const bump = call.risk === "high" ? 1 : 0;
  const base = Math.min(4, COMPLEXITY.indexOf(call.complexity) + 1 + bump);
  const rt =
    call.coordination !== undefined
      ? (call.ladder?.tier ?? `T${Number(call.coordination) + 1}`)
      : `T${Math.min(4, base + (implementing ? 0 : bump))}`;
  const floors = models.tierFloors(assets);
  const floor = call.ladder?.floor ?? Number(floors.get(rt));
  const context: Context = {
    ...(call.coordination !== undefined ? { ladderCap: call.ladder?.cap ?? "high" } : {}),
    assets,
    unreadableOffer: call.unreadableOffer,
    floor,
    taskFloor: call.taskFloor ?? floor,
    paced: floor >= Number(floors.get("T3")),
    resolve,
    now,
    emergency: models.emergencyEfforts(catalog),
    avoid: models.avoidMatch(assets, resolve),
    author,
  };
  return { context, rt, floor };
}

function scanItemOffers(call: RankCall, host: SelectHost, implementing: boolean) {
  const { catalog, resolve, now } = host;
  const { assets: given, shared, poolId, rows } = viewed(host.assets, host.rows);
  models.checkView(given);
  const worker = implementing && call.coordination === undefined;
  const task = { complexity: call.complexity, risk: call.risk, now };
  const nativeFastTiers = call.serviceTier !== undefined;
  const grants = requireDefaults(given, catalog, task, call.untracked, worker, nativeFastTiers);
  const assets = cooled(given, rows, resolve, now);
  const hasCooldown = assets !== given;
  const author = implementing ? undefined : models.resolveImplementer(catalog, call.implementer);
  if (!implementing && author === undefined) {
    call.onUnknownImplementer?.();
    return deferNow("unknown implementer");
  }
  const { context, rt, floor } = rankContext(call, host, assets, author, implementing);
  const granted =
    call.overrideBaseline === true
      ? new Set<string>()
      : grants.resetNotes(call.available, shared, resolve);
  if (author !== undefined)
    for (const line of grants.skipped(author.get("id") as string)) granted.add(line);
  const previewGrants: PreviewGrant[] = [];
  const scan: Scanned = { rows: [], notes: [], excluded: new Map(), granted };
  const ranking = {
    context,
    author,
    highRisk: call.risk === "high" || rt === "T4",
    previewGrants: implementing && call.risk === "high" ? previewGrants : undefined,
    untracked: call.untracked === true,
    forSelect: call.forSelect,
    grants,
    serviceTier: call.serviceTier,
    shared,
    poolId,
  };
  for (const pair of call.available) consider(ranking, scan, pair);
  if (scan.granted.size > 10) deferNow("a capped note list");
  penalize(scan.rows);
  const meet = [...scan.rows];
  requireOneRoute(meet);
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
    floor,
  };
}

export function overrideOffers(
  call: RankCall,
  host: SelectHost,
): ReturnType<typeof scanItemOffers> {
  const result = scanItemOffers(call, host, call.implementer === "");
  const row = result.scan.rows[0];
  // A cross-family reviewer cannot weaken the baseline's independence.
  if (result.author !== undefined && (row === undefined || stageOf(result.author, row.model) !== 1))
    deferNow("override target needs Python");
  return result;
}

export function implementerOffers(
  call: RankCall,
  host: SelectHost,
): ReturnType<typeof scanItemOffers> {
  return scanItemOffers(call, host, true);
}

function rank(call: RankCall, host: SelectHost): Pick {
  const { catalog } = host;
  const offers = scanItemOffers(call, host, false);
  const { author, shared, poolId, assets, rt, hasCooldown, scan, meet } = offers;
  if (author === undefined) return deferNow("unknown implementer");
  const sorted = [...meet];
  const order = (rows: Row[]) => {
    orderOffers(catalog, rows);
    bands(rows, assets);
    return rows[0];
  };
  const winner = order(sorted);
  for (const stage of [1, 2, 3] as const) {
    const row = sorted.find((one) => stageOf(author, one.model) === stage);
    if (row === undefined) continue;
    const scanned = { offers, host, available: call.available, tier: rt, floor: offers.floor };
    const reserved = reserveNotes(row, meet, scanned, call.forSelect ?? false);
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
    return {
      stage,
      pair: row.pair,
      poolId: poolId(row.provider),
      catalogId: row.id,
      effort: row.effort,
      rung: rungOf(row),
      serviceTier: row.serviceTier?.name ?? "default",
      candidates: [...scoreBreakdown.keys()],
      scoreBreakdown,
      provisional: false,
      quotaReasonMask: mask,
      notes:
        call.overrideBaseline === true
          ? [...scan.granted]
          : [
              ...spareAdvisory(scan, winner?.pair === row.pair ? paceAdvice(meet, row, order) : []),
              ...noteLines(scan.notes.filter(([, why]) => why.startsWith("over pace: "))),
              ...reserved,
              ...sameFamily(stage, native, rt),
              ...scan.granted,
              ...(row.serviceTier?.advisory === undefined ? [] : [row.serviceTier.advisory]),
            ],
      action: `dispatch reviewer ${dispatchRef(row)} now${fresh}`,
      ...(hasCooldown ? { hasCooldown } : {}),
      ...(scan.notes.some(([, why]) => !why.startsWith("over pace: "))
        ? { hasSkipNotes: true }
        : {}),
    };
  }
  call.onEmpty?.(offers);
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
  rows.sort(compareOffers);
}
