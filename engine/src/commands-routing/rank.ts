// `select` over `assets-shape.ts` state: the offers that meet a tier, and the implementer or
// reviewer dispatch (reviewer: another family). `ladder.ts` answers the orchestrator.
import { resolve } from "node:path";

import { strip, type YamlMap } from "../core/yaml.ts";
import { capacityNote } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { rankingAssets } from "./assets-shape.ts";
import { calibrated, cooled, ledgerRows } from "./history.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

type Model = models.CatalogModel;

const ROUTED = pythonRegex(String.raw`[^ -~]|[:/@+,;&|]|\s(?:and|with)\s`, "i");
export const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
export const COSTS = ["cheap", "normal", "expensive", "emergency"];
export const POLICIES = ["ending", "spend-first", "normal", "preserve"];
const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];
const BY_PROVIDER = [
  "provider exhausted",
  "pay-per-use/avoid, skipped",
  "previous exhaustion expired -> treating provider as ok",
];
export const REPORT_CONTRACT = [
  "REVIEWER ONLY: Start the report with these headers, using one verdict and actual counts.",
  "VERDICT: clean|findings|regression|design-gap (use findings + regression-vs-base on round 1 or vs base; regression only after a prior fix)",
  "FINDINGS: CLASS=COUNT ... (required for findings; clean permits positive counts only for follow-up or accepted-risk); when VERDICT is not clean, also include a separate line starting with ITEMS: <id>:<class>:<real|ci|contrived> ... (e.g. ITEMS: F1:security:real F2:accepted-risk:contrived)",
  "Finding classes: regression-vs-base, security, data-loss, follow-up, accepted-risk, false-pass, hang, ci-fail, other",
];

export type Selection = {
  role: string;
  explicit: boolean;
  implementer: string;
  complexity: string;
  risk: string;
  pairs: readonly string[];
};

export type Context = {
  assets: YamlMap;
  now: { ms: number; offsetMinutes: number };
  resolve: models.Resolve;
  emergency: ReadonlySet<string | null>;
  avoid: ReturnType<typeof models.avoidMatch>;
  author?: Model | undefined;
  floor: number;
  paced: boolean;
  /** The orchestrator's `max_effort`; set only for its ladder, which also excludes coordinators. */
  ladderCap?: string;
};

export type Row = {
  pair: string;
  provider: string;
  model: Model;
  id: string;
  /** The pool, its expiring quota and whether the rung is an emergency one, as calibration reads. */
  pool: string;
  surplus: number;
  emergency: boolean;
  effort: string;
  /** Rated efforts the pool offers up to the cap, lowest effort first. */
  rated: [string, number][];
  key: number[];
};

export type Scan = { rows: Row[]; notes: [string, string][] };

function independent(author: Model, model: Model): boolean {
  const [mine, theirs] = [models.family(author), models.family(model)];
  if (mine === undefined || theirs === undefined || mine === theirs) return false;
  if (author.get("coordinator") === true || model.get("coordinator") === true) return false;
  const spellings = (m: Model) =>
    models
      .modelNames(m)
      .map((name) =>
        ROUTED.test(name) ? deferNow("model identity needs Python") : `-${models.norm(name)}-`,
      );
  const theirNames = spellings(model);
  const touch = spellings(author).some((a) =>
    theirNames.some((b) => a.includes(b) || b.includes(a)),
  );
  return touch ? deferNow("model identity needs Python") : true;
}

type Effort = { effort: string; score: number; top: number; rated: [string, number][] };

export function bestEffort(
  model: Model,
  blocked: ReadonlySet<string | null>,
  floor: number,
  cap: string | undefined,
): Effort | string {
  const last = cap === undefined ? EFFORTS.length - 1 : EFFORTS.indexOf(cap);
  models.hasEffort(model, 0, blocked);
  const scores = model.get("scores");
  const known: YamlMap = scores instanceof Map ? scores : new Map();
  const rows: [string, number][] = [];
  for (const [effort, score] of known) {
    if (!EFFORTS.includes(effort)) deferNow("unknown effort in scores");
    if (typeof score === "number" && Math.abs(score) > 2147483647) deferNow("inexact score");
    const offered = !blocked.has(effort) && EFFORTS.indexOf(effort) <= last;
    if (typeof score === "number" && offered) rows.push([effort, score]);
  }
  rows.sort((a, b) => EFFORTS.indexOf(a[0]) - EFFORTS.indexOf(b[0]));
  const at = rows.findIndex((row) => row[1] >= floor);
  const found = rows[at];
  const below = rows[at - 1];
  const pick = found && below && found[1] - below[1] < 3 && below[1] >= floor ? below : found;
  if (pick) {
    const top = Math.max(...rows.map((row) => row[1]));
    return { effort: pick[0], score: pick[1], top, rated: rows };
  }
  const above = EFFORTS.indexOf(rows.at(-1)?.[0] ?? "");
  const unused = (e: string) => !blocked.has(e) && !known.has(e);
  const missing = EFFORTS.slice(above + 1, last + 1).filter(unused);
  const capped = cap === undefined ? "" : ` (<= ${cap})`;
  return missing.length > 0
    ? `no rated non-emergency effort${capped} reaches ${floor} (unrated efforts: ${missing.join(",")} -> research once)`
    : `no non-emergency effort${capped} reaches ${floor}`;
}

type Offer = { pool: YamlMap; group: YamlMap | undefined; state: string };

export function quota(
  context: Context,
  pair: string,
  found: Model | undefined,
  note: (r: string) => undefined,
): Offer | undefined {
  const provider = pair.slice(0, pair.indexOf(":"));
  const mid = pair.slice(provider.length + 1);
  const { pool, status, expired } = models.providerState(context.assets, provider, context.now);
  if (expired) note(`previous exhaustion expired -> treating provider as ${status}`);
  const alone = models.modelPolicy(pool, mid, found, undefined, context.avoid);
  if (pool.get("pay_per_use") === true || alone === "avoid")
    return note("pay-per-use/avoid, skipped");
  if (status === "exhausted") return note("provider exhausted");
  const group = models.modelGroup(pool, mid, found);
  if (group === undefined) return { pool, group: undefined, state: status };
  const name = group.get("name") as string;
  const state = models.scopeState(group, context.now);
  if (state.expired)
    note(`previous exhaustion in group ${name} expired -> treating as ${state.status}`);
  if (state.status === "exhausted") return note(`group ${name} exhausted`);
  const lock = models.modelLock(group, mid, found, context.now);
  if (lock?.expired === true) note("previous individual exhaustion expired -> treating as ok");
  else if (lock?.until !== undefined) {
    const cooling = capacityNote(group, mid, found, context.now);
    if (cooling !== undefined) return note(cooling);
    const until = new Date(lock.until).toISOString().slice(0, 19);
    return note(`model individually exhausted (until ${until}+00:00)`);
  }
  return { pool, group, state: state.status };
}

export function catalogSkip(
  found: Model | undefined,
  ladder: boolean,
  approved = false,
): string | undefined {
  if (found === undefined)
    return "not in catalog -> research once (references/research-unrated.md)";
  if (found.get("cost") === "emergency" && !approved) return "emergency, skipped";
  if (ladder && found.get("coordinator") === true)
    return "coordinator mode excluded: adds a second coordinator under yours";
  if (found.get("rating") === "unrated")
    return "unrated -> research once (references/research-unrated.md)";
  return undefined;
}

function consider(context: Context, scan: Scan, pair: string): void {
  const provider = pair.slice(0, pair.indexOf(":"));
  const mid = pair.slice(provider.length + 1);
  const note = (reason: string): undefined => {
    scan.notes.push([pair, reason]);
  };
  const [found, ambiguous] = context.resolve(mid, true, true);
  const suffixOnly = found !== undefined && context.resolve(mid, false, true)[0] === undefined;
  const pooled = models.providerState(context.assets, provider, context.now).pool.size > 0;
  if (ambiguous || (suffixOnly && !pooled)) deferNow("model route needs Python");
  if (found?.get("replaces") !== undefined) deferNow("a successor tie break needs Python");
  if (context.author && !(found && independent(context.author, found))) return;
  const offer = quota(context, pair, found, note);
  if (offer === undefined) return;
  const { pool, group, state } = offer;
  const skipped = catalogSkip(found, context.ladderCap !== undefined);
  if (found === undefined || skipped !== undefined) return note(skipped ?? "");
  const cost = COSTS.indexOf(found.get("cost") as string);
  if (cost < 0) deferNow("model cost");
  const blocked = models.instanceBlocked(pool, context.emergency, mid, found, context.resolve);
  const best = bestEffort(found, blocked, context.floor, context.ladderCap);
  if (typeof best === "string") return note(best);
  const strictness = POLICIES.indexOf(models.modelPolicy(pool, mid, found, group, context.avoid));
  const weak = context.paced && (found.get("confidence") === "low" || best.top < context.floor + 3);
  // ui, family, low quota, weak, policy, evidence, surplus, cost, effort, reset, superseded, score.
  const key = [
    0,
    0,
    Number(state === "low" && context.paced),
    Number(weak),
    strictness,
    0,
    1,
    cost,
  ];
  key.push(EFFORTS.indexOf(best.effort), 0, 0, best.score);
  const id = found.get("id") as string;
  const calibration = { pool: provider, surplus: 0, emergency: false };
  const { effort, rated } = best;
  scan.rows.push({ pair, provider, model: found, id, ...calibration, effort, rated, key });
}

export const before = (a: readonly number[], b: readonly number[]): number => {
  const at = a.findIndex((value, index) => value !== b[index]);
  return at < 0 ? 0 : (a[at] ?? 0) - (b[at] ?? 0);
};

export function rank(context: Context, pairs: readonly string[]): Scan {
  const scan: Scan = { rows: [], notes: [] };
  for (const pair of pairs) consider(context, scan, pair);
  const routes = scan.rows.map((row) => `${row.provider}\n${row.id}`);
  if (new Set(routes).size !== routes.length) deferNow("two routes to one model");
  scan.rows.sort((a, b) => before(a.key, b.key));
  return scan;
}

export function noteLines(notes: Scan["notes"]): string[] {
  const groups = new Map<string, Map<string, number>>();
  for (const [offered, why] of notes) {
    // Python splits the joined note at its first ": ", which an offer may itself contain.
    const [pair = "", ...rest] = `${offered}: ${why}`.split(": ");
    const reason = rest.join(": ");
    const label = BY_PROVIDER.includes(reason) ? (pair.split(":")[0] ?? "") : pair;
    const counts = groups.get(reason) ?? new Map<string, number>();
    counts.set(label, (counts.get(label) ?? 0) + 1);
    groups.set(reason, counts);
  }
  if (notes.length > 10) deferNow("capped notes");
  return [...groups].map(([reason, counts]) => {
    const items = [...counts].map(([label, n]) => (n > 1 ? `${label} (${n})` : label));
    return `note: ${reason}: ${items.join(", ")}`;
  });
}

const harnessMid = (row: Row): string => strip(row.pair.slice(row.pair.indexOf(":") + 1));

/** `_cand_ref`: the offered route at an effort. */
export function candRef(row: Row, effort: string = row.effort): string {
  const mid = harnessMid(row);
  const separator = row.provider.includes("/") || mid.includes(":") ? ":" : "/";
  return `${row.provider}${separator}${mid} @ ${effort}`;
}

export function dispatchRef(row: Row): string {
  const mid = harnessMid(row);
  const same = mid.toLowerCase().replaceAll(".", "-") === row.id.toLowerCase().replaceAll(".", "-");
  const catalogId = same ? "" : `, catalog_id=${row.id}`;
  return `${candRef(row)} (service_tier=default${catalogId})`;
}

/** `rank_candidates`' first offer; a reserve pick can add pace advice, which stays Python's. */
export function pickable(scan: Scan): Row {
  const row = scan.rows[0] ?? deferNow("no offer meets the tier");
  return row.key[4] === POLICIES.indexOf("preserve") ? deferNow("a reserve pick") : row;
}

type Ranking = {
  context: (floor: number, extra?: Pick<Context, "author" | "ladderCap">) => Context;
  floors: ReturnType<typeof models.tierFloors>;
  catalog: models.Catalog;
  resolve: models.Resolve;
  /** Empty unless the ranking reads the ledger. */
  history: ReturnType<typeof ledgerRows>;
};

/** Runs a ranking over the loaded state; whatever Python would read differently defers. */
export function ranking(
  env: RoutingEnv,
  run: (state: Ranking) => RoutingResult,
  readsLedger = false,
): RoutingResult {
  try {
    const given = rankingAssets(env, readsLedger);
    models.checkView(given);
    const catalog = models.loadCatalog(skillFile("catalog.yaml"), resolve(env.cwd, env.assetsPath));
    const match = models.resolver(catalog);
    const history = readsLedger ? ledgerRows(env) : [];
    // Python reads a time without an offset in the local zone.
    const now = { ms: Date.now(), offsetMinutes: -new Date().getTimezoneOffset() };
    const assets = cooled(given, history, match, now);
    const floors = models.tierFloors(assets);
    const context: Ranking["context"] = (floor, extra) => ({
      ...extra,
      assets,
      floor,
      paced: floor >= Number(floors.get("T3")),
      resolve: match,
      now,
      emergency: models.emergencyEfforts(catalog),
      avoid: models.avoidMatch(assets, match),
    });
    return run({ context, floors, catalog, resolve: match, history });
  } catch (error) {
    if (error instanceof models.Defer) return deferNow(error.message);
    if (error instanceof Error && "code" in error) return deferNow("state Python cannot read");
    throw error;
  }
}

export function selectRanked(given: Selection, env: RoutingEnv): RoutingResult {
  const select = (state: Ranking): RoutingResult => {
    const { context, floors, catalog, history } = state;
    const author =
      given.role === "reviewer"
        ? (models.resolveImplementer(catalog, given.implementer) ?? deferNow("unknown implementer"))
        : undefined;
    const bump = given.risk === "high" ? 1 : 0;
    const base = Math.min(4, COMPLEXITY.indexOf(given.complexity) + 1 + bump);
    const tier = author ? Math.min(4, base + bump) : base;
    const at = context(Number(floors.get(`T${tier}`)), { author });
    const scan = rank(at, given.pairs);
    // Only the implementer ranking reads how work turned out.
    const evidence = {
      rows: history,
      assets: at.assets,
      catalog,
      resolve: state.resolve,
      now: at.now.ms,
    };
    let order: { rows: readonly Row[]; lines: string[] } = { rows: scan.rows, lines: [] };
    if (!author && history.length > 0 && scan.rows.length > 0)
      order = calibrated(scan.rows, {
        ...evidence,
        complexity: given.complexity,
        risk: given.risk,
      });
    const pick = pickable({ ...scan, rows: [...order.rows] });
    const lines = author
      ? [action(`dispatch reviewer ${dispatchRef(pick)} now`)]
      : [
          ...order.lines,
          ...noteLines(scan.notes),
          action(`dispatch ${dispatchRef(pick)} now; choose the reviewer when its step starts`),
        ];
    const contract = author && given.explicit ? REPORT_CONTRACT : [];
    return handled(0, [...contract, ...lines]);
  };
  return ranking(env, select, true);
}
