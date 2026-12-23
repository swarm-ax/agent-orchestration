// `select` over `assets-shape.ts` state: only a tier-meeting dispatch (reviewer: another family).
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { strip, type YamlMap } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { rankingAssets } from "./assets-shape.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

type Model = models.CatalogModel;

const CATALOG = new URL("../../../skills/agent-orchestration/catalog.yaml", import.meta.url);
const ROUTED = pythonRegex(String.raw`[^ -~]|[:/@+,;&|]|\s(?:and|with)\s`, "i");
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
const COSTS = ["cheap", "normal", "expensive", "emergency"];
const POLICIES = ["ending", "spend-first", "normal", "preserve"];
const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];
const BY_PROVIDER = [
  "provider exhausted",
  "pay-per-use/avoid, skipped",
  "previous exhaustion expired -> treating provider as ok",
];
const REPORT_CONTRACT = [
  "REVIEWER ONLY: Start the report with these headers, using one verdict and actual counts.",
  "VERDICT: clean|findings|regression|design-gap",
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

type Context = {
  assets: YamlMap;
  now: { ms: number; offsetMinutes: number };
  resolve: models.Resolve;
  emergency: ReadonlySet<string | null>;
  avoid: ReturnType<typeof models.avoidMatch>;
  author?: Model | undefined;
  floor: number;
  paced: boolean;
};

type Row = {
  pair: string;
  provider: string;
  model: Model;
  id: string;
  effort: string;
  key: number[];
};

type Scan = { rows: Row[]; notes: [string, string][] };

/** `independent` for another family: no identity in common, else Python decides. */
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

/** `best_effort` over the offered efforts, one lower when under 3 points away, else why none. */
function bestEffort(model: Model, blocked: ReadonlySet<string | null>, floor: number) {
  models.hasEffort(model, 0, blocked);
  const scores = model.get("scores");
  const known: YamlMap = scores instanceof Map ? scores : new Map();
  const rows: [string, number][] = [];
  for (const [effort, score] of known) {
    if (!EFFORTS.includes(effort)) deferNow("unknown effort in scores");
    if (typeof score === "number" && !blocked.has(effort)) rows.push([effort, score]);
  }
  rows.sort((a, b) => EFFORTS.indexOf(a[0]) - EFFORTS.indexOf(b[0]));
  const at = rows.findIndex((row) => row[1] >= floor);
  const found = rows[at];
  const below = rows[at - 1];
  const pick = found && below && found[1] - below[1] < 3 && below[1] >= floor ? below : found;
  if (pick) return { effort: pick[0], score: pick[1], top: Math.max(...rows.map((row) => row[1])) };
  const above = EFFORTS.indexOf(rows.at(-1)?.[0] ?? "");
  const missing = EFFORTS.slice(above + 1).filter((e) => !blocked.has(e) && !known.has(e));
  return missing.length > 0
    ? `no rated non-emergency effort reaches ${floor} (unrated efforts: ${missing.join(",")} -> research once)`
    : `no non-emergency effort reaches ${floor}`;
}

/** The pool policy and quota state of an offer: its status and group, or undefined when skipped. */
function quota(
  context: Context,
  pair: string,
  found: Model | undefined,
  note: (r: string) => void,
) {
  const provider = pair.slice(0, pair.indexOf(":"));
  const mid = pair.slice(provider.length + 1);
  const { pool, status, expired } = models.providerState(context.assets, provider, context.now);
  if (expired) note(`previous exhaustion expired -> treating provider as ${status}`);
  const alone = models.modelPolicy(pool, mid, found, undefined, context.avoid);
  if (pool.get("pay_per_use") === true || alone === "avoid")
    return note("pay-per-use/avoid, skipped");
  if (status === "exhausted") return note("provider exhausted");
  const group = models.modelGroup(pool, mid, found);
  if (group === undefined) return { pool, group: undefined as YamlMap | undefined, state: status };
  const name = strip(group.get("name") as string);
  const state = models.scopeState(group, context.now);
  if (state.expired)
    note(`previous exhaustion in group ${name} expired -> treating as ${state.status}`);
  if (state.status === "exhausted") return note(`group ${name} exhausted`);
  const lock = models.modelLock(group, mid, found, context.now);
  if (lock?.expired === true) note("previous individual exhaustion expired -> treating as ok");
  else if (lock?.until !== undefined) {
    const until = new Date(lock.until).toISOString().slice(0, 19);
    return note(`model individually exhausted (until ${until}+00:00)`);
  }
  return { pool, group, state: state.status };
}

/** Why the catalog entry itself (or its absence) keeps an offer out. */
function catalogSkip(found: Model | undefined): string | undefined {
  if (found === undefined)
    return "not in catalog -> research once (references/research-unrated.md)";
  if (found.get("cost") === "emergency") return "emergency, skipped";
  if (found.get("rating") === "unrated")
    return "unrated -> research once (references/research-unrated.md)";
  return undefined;
}

/** `_eligible_offer`, then the effort and precedence key of one offer. */
function consider(context: Context, scan: Scan, pair: string): void {
  const provider = pair.slice(0, pair.indexOf(":"));
  const mid = pair.slice(provider.length + 1);
  const note = (reason: string) => void scan.notes.push([pair, reason]);
  const [found, ambiguous] = context.resolve(mid, true, true);
  const suffixOnly = found !== undefined && context.resolve(mid, false, true)[0] === undefined;
  const pooled = models.providerState(context.assets, provider, context.now).pool.size > 0;
  if (ambiguous || (suffixOnly && !pooled)) deferNow("model route needs Python");
  if (found?.get("replaces") !== undefined) deferNow("a successor tie break needs Python");
  if (context.author && !(found && independent(context.author, found))) return;
  const offer = quota(context, pair, found, note);
  if (offer === undefined) return;
  const { pool, group, state } = offer;
  const skipped = catalogSkip(found);
  if (found === undefined || skipped !== undefined) return note(skipped ?? "");
  const cost = COSTS.indexOf(found.get("cost") as string);
  if (cost < 0) deferNow("model cost");
  const blocked = models.instanceBlocked(pool, context.emergency, mid, found, context.resolve);
  const best = bestEffort(found, blocked, context.floor);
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
  scan.rows.push({ pair, provider, model: found, id, effort: best.effort, key });
}

const before = (a: readonly number[], b: readonly number[]): number => {
  const at = a.findIndex((value, index) => value !== b[index]);
  return at < 0 ? 0 : (a[at] ?? 0) - (b[at] ?? 0);
};

function rank(context: Context, pairs: readonly string[]): Scan {
  const scan: Scan = { rows: [], notes: [] };
  for (const pair of pairs) consider(context, scan, pair);
  const routes = scan.rows.map((row) => `${row.provider}\n${row.id}`);
  if (new Set(routes).size !== routes.length) deferNow("two routes to one model");
  scan.rows.sort((a, b) => before(a.key, b.key));
  return scan;
}

function noteLines(notes: Scan["notes"]): string[] {
  const groups = new Map<string, Map<string, number>>();
  for (const [pair, reason] of notes) {
    const label = BY_PROVIDER.includes(reason) ? pair.slice(0, pair.indexOf(":")) : pair;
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

function dispatchRef(row: Row): string {
  const mid = strip(row.pair.slice(row.pair.indexOf(":") + 1));
  const separator = row.provider.includes("/") || mid.includes(":") ? ":" : "/";
  const same = mid.toLowerCase().replaceAll(".", "-") === row.id.toLowerCase().replaceAll(".", "-");
  const catalogId = same ? "" : `, catalog_id=${row.id}`;
  return `${row.provider}${separator}${mid} @ ${row.effort} (service_tier=default${catalogId})`;
}

/** `rank_candidates`' first offer; a reserve pick can add pace advice, which stays Python's. */
function pickable(scan: Scan): Row {
  const row = scan.rows[0] ?? deferNow("no offer meets the tier");
  return row.key[4] === POLICIES.indexOf("preserve") ? deferNow("a reserve pick") : row;
}

/** The ranking of a checked `select` call; throws to defer. */
export function selectRanked(given: Selection, env: RoutingEnv): RoutingResult {
  try {
    const assets = rankingAssets(env);
    models.checkView(assets);
    const catalog = models.loadCatalog(fileURLToPath(CATALOG), resolve(env.cwd, env.assetsPath));
    const match = models.resolver(catalog);
    const author =
      given.role === "reviewer"
        ? (models.resolveImplementer(catalog, given.implementer) ?? deferNow("unknown implementer"))
        : undefined;
    const floors = models.tierFloors(assets);
    const bump = given.risk === "high" ? 1 : 0;
    const base = Math.min(4, COMPLEXITY.indexOf(given.complexity) + 1 + bump);
    const tier = author ? Math.min(4, base + bump) : base;
    const floor = Number(floors.get(`T${tier}`));
    const context: Context = {
      assets,
      author,
      floor,
      paced: floor >= Number(floors.get("T3")),
      resolve: match,
      now: { ms: Date.now(), offsetMinutes: 0 },
      emergency: models.emergencyEfforts(catalog),
      avoid: models.avoidMatch(assets, match),
    };
    const scan = rank(context, given.pairs);
    const pick = pickable(scan);
    const lines = author
      ? [action(`dispatch reviewer ${dispatchRef(pick)} now`)]
      : [
          ...noteLines(scan.notes),
          action(`dispatch ${dispatchRef(pick)} now; choose the reviewer when its step starts`),
        ];
    const contract = author && given.explicit ? REPORT_CONTRACT : [];
    return handled(0, [...contract, ...lines]);
  } catch (error) {
    if (error instanceof models.Defer) return deferNow(error.message);
    if (error instanceof Error && "code" in error) return deferNow("state Python cannot read");
    throw error;
  }
}
