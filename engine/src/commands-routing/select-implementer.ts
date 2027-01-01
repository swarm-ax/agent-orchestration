import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { text, type Flags } from "./argv.ts";
import { calibrated, capabilityLine, cooled, markHandbacks } from "./history.ts";
import {
  implementerHost,
  requireFreeInstances,
  requireQuietFollowups,
} from "./implementer-host.ts";
import { formStop, STACKED } from "./implementer-stop.ts";
import { dispatchRef, noteLines, POLICIES, type Row } from "./rank.ts";
import {
  bands,
  consider,
  orderOffers,
  paceAdvice,
  penalize,
  requireOneRoute,
  reserveNotes,
  spareAdvisory,
  type Scanned,
} from "./reviewer-rank.ts";
import { requireDefaults, viewed } from "./reviewer-view.ts";
import {
  action,
  deferNow,
  handled,
  mustSurface,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];
const RISKS = ["low", "medium", "high"];

function applyFamilyKeys(rows: readonly Row[], family: string): void {
  for (const row of rows) {
    const strengths = row.model.get("strengths");
    if (
      strengths !== undefined &&
      (!Array.isArray(strengths) || strengths.some((tag) => typeof tag !== "string"))
    )
      deferNow("model strengths need Python");
    const tags = strengths ?? [];
    row.key[0] = Number(!tags.includes("ui-ux-review"));
    row.key[1] = Number(
      models.norm(row.id) !== models.norm(family) &&
        models.family(row.model) !== family &&
        !tags.some((tag) => typeof tag === "string" && tag.toLowerCase() === family),
    );
  }
}

function ranked(
  host: ReturnType<typeof implementerHost>,
  pairs: readonly string[],
  call: { complexity: string; risk: string },
  family: string,
  ui: boolean,
  surface: string,
  harness: string,
  env: RoutingEnv,
): RoutingResult {
  const { catalog, resolve, now } = host;
  const { assets: given, shared, poolId, rows } = viewed(host.assets, host.rows);
  models.checkView(given);
  if (rows.some((row, index) => row !== host.rows[index]))
    deferNow("a ledger provider alias needs resolution");
  if (pairs.some((pair) => shared(pair) !== pair)) deferNow("a harness alias needs resolution");
  const grants = requireDefaults(
    given,
    catalog,
    { ...call, role: "implementer", now, poolId },
    false,
    true,
    false,
    true,
  );
  const assets = cooled(given, rows, resolve, now);
  const floors = models.tierFloors(assets);
  const bump = call.risk === "high" ? 1 : 0;
  const tier = `T${Math.min(4, COMPLEXITY.indexOf(call.complexity) + 1 + bump)}`;
  const floor = Number(floors.get(tier));
  const highRisk = call.risk === "high" || tier === "T4";
  const context = {
    assets,
    resolve,
    now,
    floor,
    paced: floor >= Number(floors.get("T3")),
    emergency: models.emergencyEfforts(catalog),
    avoid: models.avoidMatch(assets, resolve),
  };
  const scan: Scanned = {
    rows: [],
    notes: [],
    granted: new Set(),
    excluded: new Map(),
  };
  const offers = { author: undefined, assets, shared, poolId, grants, scan };
  for (const pair of pairs) consider({ context, grants, shared, poolId, highRisk }, scan, pair);
  if (scan.granted.size) deferNow("skipped implementer offers");
  const below = { ...call, available: pairs, implementer: "", capsCounted: true };
  const stop = formStop({ offers, tier, floor, below }, { host, env, harness }, surface, ui);
  if (stop !== undefined) {
    host.passed();
    return stop;
  }
  requireOneRoute(scan.rows);
  if (family) applyFamilyKeys(scan.rows, family);
  penalize(scan.rows);
  const evidence = { rows, assets, catalog, resolve, now: now.ms, ...call };
  const lines = markHandbacks(scan.rows, evidence);
  const original = [...scan.rows];
  const sort = (order: Row[]) => {
    orderOffers(catalog, order);
    bands(order, assets);
    return order[0];
  };
  sort(scan.rows);
  const order = calibrated(scan.rows, evidence, undefined, true);
  const pick = order.rows[0] ?? deferNow("no offer meets the tier");
  if (scan.notes.length > 0 && (family !== "" || ui) && (pick.key[0] === 1 || pick.key[1] === 1))
    deferNow("skipped implementer offers");
  lines.push(...order.lines);
  const providers = scan.rows.map((row) => row.provider);
  const advisory = capabilityLine(evidence, providers, pick.provider, harness);
  if (advisory !== undefined) lines.push(advisory);
  if (surface) lines.unshift(STACKED);
  else if (pick.key[0] === 1 || pick.key[1] === 1) lines.push(preferenceNote(pick));
  lines.push(...reserveNotes(pick, scan.rows, { offers, host, available: pairs, tier, floor }));
  lines.push(...spareAdvisory(scan, paceAdvice(original, pick, sort)));
  if (scan.notes.length > 0) lines.push(...noteLines(scan.notes));
  const dispatch = action(
    `dispatch ${dispatchRef(pick)} now; choose the reviewer when its step starts`,
  );
  // Python reads the follow-ups only for an offer it dispatches.
  requireQuietFollowups(host);
  host.passed();
  lines.push(dispatch);
  return handled(0, lines);
}

function preferenceNote(row: Row): string {
  const score = row.rated.find(([effort]) => effort === row.effort)?.[1];
  if (score === undefined || Number.isInteger(score) || Math.abs(score) < 1e-4)
    deferNow("score spelling needs Python");
  const policy = POLICIES[row.key[4] ?? -1];
  const state = row.pace?.status;
  const status = state !== undefined && state !== "ok" ? `, status ${state}` : "";
  return (
    "[note] preferred option unavailable in this harness; using best available model " +
    `(${row.provider} / ${row.id} @ ${row.effort} (score ${score}, policy ${policy}${status}))`
  );
}

const simpleFamily = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
function requireForm(flags: Flags, family: string, surface: string): void {
  if (flags.has("--plan")) {
    if (
      !text(flags, "--plan") ||
      !text(flags, "--ref") ||
      flags.has("--surface-rule") ||
      flags.has("--prefer-family") ||
      flags.has("--ui") ||
      text(flags, "--role") !== "implementer"
    )
      deferNow("plan implementer arguments");
    return;
  }
  if (flags.has("--role") && text(flags, "--role") !== "implementer")
    deferNow("explicit role needs Python");
  if (flags.has("--prefer-family")) {
    if (
      !flags.has("--ui") ||
      flags.has("--surface-rule") ||
      !simpleFamily.test(family) ||
      family === "any" ||
      ["t1", "t2", "t3", "t4"].includes(family)
    )
      deferNow("UI family preference");
  } else if (surface !== "stacked" || flags.has("--ui")) deferNow("surface rule needs Python");
}

export function selectImplementer(
  flags: Flags,
  pairs: readonly string[],
  env: RoutingEnv,
  harness: string,
  owner: import("./owner-result.ts").OwnerOutput,
): RoutingResult {
  const family = text(flags, "--prefer-family").toLowerCase();
  const surface = text(flags, "--surface-rule");
  const complexity = text(flags, "--complexity");
  const risk = text(flags, "--risk");
  if (
    !COMPLEXITY.includes(complexity) ||
    !RISKS.includes(risk) ||
    !flags.has("--available") ||
    pairs.length === 0 ||
    flags.has("--implementer") ||
    flags.has("--coordination")
  )
    deferNow("untracked implementer arguments");
  requireForm(flags, family, surface);
  try {
    const host = implementerHost(env, text(flags, "--plan"), text(flags, "--ref"), owner);
    const asking = { role: "implementer", ref: text(flags, "--ref") || undefined };
    requireFreeInstances(host, asking, env);
    const ui = flags.has("--ui");
    return ranked(host, pairs, { complexity, risk }, family, ui, surface, harness, env);
  } catch (error) {
    if (mustSurface(error)) throw error;
    return deferNow(error instanceof Error ? error.message : "implementer ranking needs Python");
  }
}
