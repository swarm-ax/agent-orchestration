import { strip, type YamlMap } from "../core/yaml.ts";
import { capacityNote } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import type { PaceOffer } from "./pace-order.ts";
import { nextReset, requireNoResetPreview } from "./reviewer-pacing.ts";
import type { ServiceTier } from "./select-fast-tier.ts";
export type { RankServiceTier } from "./select-fast-tier.ts";
import { deferNow } from "./types.ts";

type Model = models.CatalogModel;

const ROUTED = pythonRegex(String.raw`[^ -~]|[:/@+,;&|]|\s(?:and|with)\s`, "i");
export const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
export const COSTS = ["cheap", "normal", "expensive", "emergency"];
export const POLICIES = ["ending", "spend-first", "normal", "preserve"];
const BY_PROVIDER = [
  "provider exhausted",
  "pay-per-use/avoid, skipped",
  "unreadable groups; run check --assets <path> to repair",
  "unreadable policy; run check --assets <path> to repair",
  "previous exhaustion expired -> treating provider as ok",
  "provider low (blocked by pre-flight threshold)",
];
const NOTE_CAP = 10;
const PACING_PREFIX = "advisory: quota pacing ";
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
  /** The offers before exclusions. */
  discovery: readonly string[];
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
  unreadableOffer?: ((pool: YamlMap) => "groups" | "policy" | undefined) | undefined;
  taskFloor?: number;
  /** The orchestrator's `max_effort`; set only for its ladder, which also excludes coordinators. */
  ladderCap?: string;
  includeEmergency?: boolean;
  /** Escalation can order by the strongest rated effort while retaining the whole offer. */
  top?: boolean;
  orderKey?: (offer: Offer, model: Model, best: Effort, policy: string) => number[];
  /** `exhaust` owns the manual reset it is answering, so ranking offers no preview. */
  handlesReset?: boolean;
};

export type Row = {
  demoted?: boolean;
  pair: string;
  provider: string;
  model: Model;
  id: string;
  /** The pool, its expiring quota and whether the rung is an emergency one, as calibration reads. */
  pool: string;
  surplus: number;
  emergency: boolean;
  effort: string;
  serviceTier?: ServiceTier | undefined;
  /** Rated efforts the pool offers up to the cap, lowest effort first. */
  rated: [string, number][];
  blocked?: ReadonlySet<string | null>;
  key: number[];
  pace?: PaceOffer;
  /** Matched by a suffix of the offered spelling only, so an exact route of the model sorts first. */
  suffix?: boolean;
  /** No binding window of the offer's quota has a complete reading (`_quota_pace`). */
  paceMissing?: boolean;
};

export type Scan = { advice?: string[]; rows: Row[]; notes: [string, string][] };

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

export function ratedEfforts(
  model: Model,
  blocked: ReadonlySet<string | null>,
  cap?: string,
): [string, number][] {
  const last = cap === undefined ? EFFORTS.length - 1 : EFFORTS.indexOf(cap);
  models.hasEffort(model, 0, blocked);
  const scores = model.get("scores");
  const known: YamlMap = scores instanceof Map ? scores : new Map();
  const rows: [string, number][] = [];
  for (const [effort, score] of Array.from(known)) {
    if (!EFFORTS.includes(effort)) deferNow("unknown effort in scores");
    if (typeof score === "number" && Math.abs(score) > 2147483647) deferNow("inexact score");
    const offered = !blocked.has(effort) && EFFORTS.indexOf(effort) <= last;
    if (typeof score === "number" && offered) rows.push([effort, score]);
  }
  rows.sort((a, b) => EFFORTS.indexOf(a[0]) - EFFORTS.indexOf(b[0]));
  return rows;
}

export function bestEffort(
  model: Model,
  blocked: ReadonlySet<string | null>,
  floor: number,
  cap: string | undefined,
  pickTop = false,
): Effort | string {
  const rows = ratedEfforts(model, blocked, cap);
  const top = rows.reduce<[string, number] | undefined>(
    (best, current) => (best === undefined || current[1] > best[1] ? current : best),
    undefined,
  );
  const at = rows.findIndex((row) => row[1] >= floor);
  const found = rows[at];
  const below = rows[at - 1];
  const knee = found && below && found[1] - below[1] < 3 && below[1] >= floor ? below : found;
  const pick = pickTop ? top : knee;
  if (pick && top) return { effort: pick[0], score: pick[1], top: top[1], rated: rows };
  const last = cap === undefined ? EFFORTS.length - 1 : EFFORTS.indexOf(cap);
  const scores = model.get("scores");
  const known: YamlMap = scores instanceof Map ? scores : new Map();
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
  if (pool.get("pay_per_use") === true || alone === "avoid") {
    const unreadable = context.unreadableOffer?.(pool);
    return note(
      unreadable
        ? `unreadable ${unreadable}; run check --assets <path> to repair`
        : "pay-per-use/avoid, skipped",
    );
  }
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

function offerEffort(context: Context, model: Model, blocked: ReadonlySet<string | null>) {
  const { top, floor, taskFloor, ladderCap, emergency } = context;
  if (
    top === true &&
    taskFloor !== undefined &&
    taskFloor > floor &&
    typeof bestEffort(model, blocked, taskFloor, ladderCap) === "string" &&
    typeof bestEffort(model, emergency, taskFloor, ladderCap) !== "string"
  )
    return `no offered effort reaches ${taskFloor}`;
  return bestEffort(model, blocked, floor, ladderCap, top);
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
export function precedence(context: Context, found: Model, pool: YamlMap, offer: Sorted): number[] {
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

function basicKey(
  context: Context,
  found: Model,
  { state }: Offer,
  best: Effort,
  policy: string,
  cost: number,
): number[] {
  const strictness = POLICIES.indexOf(policy);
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
  return key;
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
  if (found?.get("replaces") !== undefined && context.orderKey === undefined)
    deferNow("a successor tie break needs Python");
  if (context.author && !(found && independent(context.author, found))) return;
  const account = models.providerState(context.assets, provider, context.now);
  if (context.handlesReset !== true)
    requireNoResetPreview(account.pool, account.status, mid, found, context.now);
  const offer = quota(context, pair, found, note);
  if (offer === undefined) return;
  const { pool, group } = offer;
  const skipped = catalogSkip(found, context.ladderCap !== undefined, context.includeEmergency);
  if (found === undefined || skipped !== undefined) return note(skipped ?? "");
  const cost = COSTS.indexOf(found.get("cost") as string);
  if (cost < 0) deferNow("model cost");
  const blocked = models.instanceBlocked(pool, context.emergency, mid, found, context.resolve);
  const best = offerEffort(context, found, blocked);
  if (typeof best === "string") return note(best);
  const policy = models.modelPolicy(pool, mid, found, group, context.avoid);
  const id = found.get("id") as string;
  const calibration = { pool: provider, surplus: 0, emergency: false };
  const { effort, rated } = best;
  scan.rows.push({
    pair,
    provider,
    model: found,
    id,
    ...calibration,
    effort,
    rated,
    key:
      context.orderKey?.(offer, found, best, policy) ??
      basicKey(context, found, offer, best, policy, cost),
  });
}

export const before = (a: readonly number[], b: readonly number[]): number => {
  const at = a.findIndex((value, index) => value !== b[index]);
  return at < 0 ? 0 : (a[at] ?? 0) - (b[at] ?? 0);
};

export function rank(
  context: Context,
  pairs: readonly string[],
  order?: (rows: Row[]) => void,
): Scan {
  const scan: Scan = { rows: [], notes: [] };
  for (const pair of pairs) consider(context, scan, pair);
  const routes = scan.rows.map((row) => `${row.provider}\n${row.id}`);
  if (new Set(routes).size !== routes.length) deferNow("two routes to one model");
  if (order === undefined) scan.rows.sort((a, b) => before(a.key, b.key));
  else order(scan.rows);
  // Exhaust derives its no-match action from the displayed notes, while Python reads the raw notes.
  const research = "research-unrated.md";
  if (
    scan.rows.length === 0 &&
    scan.notes.length > NOTE_CAP &&
    scan.notes.some(([pair, reason]) => pair.includes(research) || reason.includes(research)) &&
    !noteLines(scan.notes).some((line) => line.includes(research))
  )
    deferNow("selection fallback needs Python");
  return scan;
}

function capNotes(items: string[]): string[] {
  return items.length <= NOTE_CAP
    ? items
    : [...items.slice(0, NOTE_CAP), `… ${items.length - NOTE_CAP} more (rerun with --full)`];
}

export function noteLines(notes: Scan["notes"], extra: string[] = []): string[] {
  const advisories: string[] = [];
  const groups = new Map<string, Map<string, number>>();
  for (const text of [...notes.map(([pair, reason]) => `${pair}: ${reason}`), ...extra]) {
    if (text.startsWith(PACING_PREFIX)) {
      advisories.push(text);
      continue;
    }
    // Python splits the joined note at its first ": ", which an offer may itself contain.
    const sep = text.indexOf(": ");
    const pair = sep === -1 ? "" : text.slice(0, sep);
    const reason = sep === -1 ? text : text.slice(sep + 2);
    const label = BY_PROVIDER.includes(reason) ? (pair.split(":")[0] ?? "") : pair;
    const counts = groups.get(reason) ?? new Map<string, number>();
    counts.set(label, (counts.get(label) ?? 0) + 1);
    groups.set(reason, counts);
  }
  const lines = [...groups].map(([reason, counts]) => {
    const items = [...counts]
      .filter(([label]) => label !== "")
      .map(([label, n]) => (n > 1 ? `${label} (${n})` : label));
    return `note: ${reason}` + (items.length ? `: ${capNotes(items).join(", ")}` : "");
  });
  return [...advisories, ...capNotes(lines)];
}

const harnessMid = (row: Row): string => strip(row.pair.slice(row.pair.indexOf(":") + 1));

/** `_offer_ref`: `provider:model @ effort` when provider has `/` or model has `:`, else `/`. */
export function offerRef(provider: string, model: string, effort: string): string {
  const separator = provider.includes("/") || model.includes(":") ? ":" : "/";
  return `${provider}${separator}${model} @ ${effort}`;
}

/** `_cand_ref`: the offered route at an effort. */
export function candRef(row: Row, effort: string = row.effort): string {
  return offerRef(row.provider, harnessMid(row), effort);
}

export function dispatchRef(row: Row): string {
  const mid = harnessMid(row);
  const same = mid.toLowerCase().replaceAll(".", "-") === row.id.toLowerCase().replaceAll(".", "-");
  const catalogId = same ? "" : `, catalog_id=${row.id}`;
  const factor = row.serviceTier?.multiplier;
  const multiplier = factor === undefined ? "" : `, quota_multiplier=${factor}`;
  return `${candRef(row)} (service_tier=${row.serviceTier?.name ?? "default"}${multiplier}${catalogId})`;
}

export const NO_USABLE_MODEL =
  "no usable model: report to the user (pay-per-use under `never` and `policy: avoid` stay excluded)";

/** `rank_candidates`' first offer; only `select` answers a reserve pick's pace advice. */
export function pickable(scan: Scan): Row {
  const row = scan.rows[0] ?? deferNow("no offer meets the tier");
  return row.key[4] === POLICIES.indexOf("preserve") ? deferNow("a reserve pick") : row;
}
