import { calibrated, cooled } from "../../commands-routing/history.ts";
import {
  candRef,
  dispatchRef,
  noteLines,
  pickable,
  rank,
  type Context,
  type Scan,
} from "../../commands-routing/rank.ts";
import type { YamlMap, YamlValue } from "../../core/entry.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { deferNow } from "../shared/result.ts";
import { manualResetAction } from "./exhaust-ledger.ts";
import { maps, requireExhaustSelectionAssets, withSelection } from "./exhaust-model.ts";
import { fmtOff, parseWinTime, type Now } from "./exhaust-reset.ts";
import { editFollowups } from "./followups-edit.ts";

type Flags = ReadonlyMap<string, string>;
type Row = Record<string, unknown>;
const value = (flags: Flags, key: string): string => flags.get(key) ?? "";
export const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];
export const pairsOf = (vals: Flags): string[] =>
  value(vals, "--available")
    .split(",")
    .map((pair) => pair.trim())
    .filter(Boolean);

type Redirect = { rc: number; lines: string[]; text: string };
type Selection = {
  vals: Flags;
  catalog: models.Catalog;
  now: Now;
  ledger: string;
  cwd: string;
  path: string;
};
type Run = { provider: string; scoped: boolean; manual: boolean };

const INERT = new Set([
  "select",
  "select-receipt",
  "review-round",
  "gate",
  "usage",
  "handback-receipt",
  "retro",
]);

const emptyList = (v: unknown): boolean =>
  v === undefined || v === null || (Array.isArray(v) && v.length === 0);

function selectionHistory(
  path: string,
  single: boolean,
  capacity?: Row,
): { capacity: Row[]; all: Row[] } {
  const rows: Row[] = [];
  const all: Row[] = [];
  for (const { text } of ledgerLines(path)) {
    if (text.trim() === "") continue;
    let row: Row | null;
    try {
      row = JSON.parse(text) as Row | null;
    } catch {
      deferNow("selection history needs Python");
    }
    if (!row || typeof row !== "object" || Array.isArray(row))
      deferNow("selection history needs Python");
    all.push(row);
    if (row.event === "capacity") rows.push(row);
    else if (
      single &&
      (INERT.has(String(row.event)) ||
        (row.event === "complete" && row.outcome === "ok" && row.findings === 0) ||
        (row.event === "dispatch-check" &&
          row.result === "match" &&
          emptyList(row.mismatches) &&
          emptyList(row.missing)))
    )
      continue;
    else if (row.event !== "friction" && row.event !== "capacity-success")
      deferNow("selection history needs Python");
  }
  if (capacity !== undefined) rows.push(capacity);
  return { capacity: rows, all };
}

function finish(run: Run, rc: number, lines: string[], action: string, text: string): Redirect {
  const next = run.manual
    ? manualResetAction(run.provider, run.scoped, action)
    : `action: ${action}`;
  return { rc: run.manual ? 3 : rc, lines: [...lines, next], text };
}

function resume(text: string, now: Now, ref: string, needs: string, after: string) {
  const fields = { kind: "resume", ref, needs, after, on_recovery: true, recorded_at: now.ts };
  const entry: YamlMap = new Map();
  for (const [key, item] of Object.entries(fields)) entry.set(key, item);
  const edited = editFollowups(text, now.ts, (_, rows) => {
    if (rows.length === 0) return void rows.push(entry);
    const old = rows[0];
    if (
      rows.length !== 1 ||
      !(old instanceof Map) ||
      old.size !== entry.size ||
      typeof old.get("recorded_at") !== "string" ||
      [...entry].some(([key, item]) => key !== "recorded_at" && old.get(key) !== item)
    )
      deferNow("existing follow-ups need Python");
  });
  if (edited.status !== "ok") deferNow("resume follow-up needs Python");
  const verb = edited.changed ? "recorded" : "already scheduled";
  const line = `followup ${verb}: [resume] ${ref} (needs ${needs}, after ${after})`;
  return { text: edited.text, line, recorded: edited.changed ? "recorded" : "in place" };
}

function hold(
  input: Selection,
  run: Run,
  context: Context,
  pairs: string[],
  tier: string,
  notes: string[],
  text: string,
): Redirect {
  if (context.author || run.manual || text === "") deferNow("selection hold needs Python");
  if (pairs.length !== 1) deferNow("competing resets need Python");
  const [provider = ""] = (pairs[0] ?? "").split(":", 1);
  const state = models.providerState(context.assets, provider, context.now);
  const until = parseWinTime(state.pool.get("exhausted_until"), input.now);
  if (
    state.status !== "exhausted" ||
    until === undefined ||
    state.pool.has("groups") ||
    state.pool.has("windows") ||
    (context.ladderCap !== undefined && state.pool.get("id") !== provider)
  )
    deferNow("scoped or unknown reset needs Python");
  const open = new Map(context.assets);
  open.set("providers", [new Map(state.pool).set("status", "ok")]);
  const candidate = pickable(rank({ ...context, assets: open }, pairs));
  const { vals, now } = input;
  const after = fmtOff(until.ms + 120_000, until.off);
  const needs = context.ladderCap !== undefined ? `provider:${provider}/${candidate.id}` : tier;
  const followup = resume(text, now, value(vals, "--ref") || "current-task", needs, after);
  notes.push(followup.line);
  const schedule = value(vals, "--schedule");
  const action = vals.has("--self")
    ? `hold until ${after}; schedule this conversation's resume` +
      (schedule
        ? `, then pause supervision schedule ${schedule} (enabled: false) once it is scheduled, and re-enable ${schedule} on resume`
        : " and pause any supervision schedule until then")
    : `hold until ${after}; follow-up ${followup.recorded}: schedule its wakeup`;
  return finish(run, 4, notes, action, followup.text);
}

function ladder(scan: Scan, tier: string, floor: number, coordination: string, self: boolean) {
  const pick = pickable(scan);
  if (scan.rows.some((row) => row.provider !== pick.provider))
    deferNow("cross-provider ladder needs Python");
  let top = pick.rated.find(([effort]) => effort === pick.effort)?.[1] ?? 0;
  const same = [candRef(pick)];
  for (const row of scan.rows)
    for (const [effort, score] of row.rated)
      if (score > top && same.length < 3) {
        top = score;
        same.push(candRef(row, effort));
      }
  const lines = [
    `orchestrator tier ${tier} (>= ${floor}; coordination ${coordination})`,
    `ladder: ${same.join(" -> ")}`,
    ...noteLines(scan.notes),
  ];
  const action = self
    ? `switch this conversation to ${candRef(pick)} in place, or hand off with orch.py launch <spec> (references/orchestrator.md "Orchestrator's own quota")`
    : `launch the orchestrator on ${dispatchRef(pick)}; climb the ladder only on an escalation trigger (references/escalation.md)`;
  return { lines, action: action + "; log it with --role orchestrator --rubric <rubric>" };
}

function selectionContext(input: Selection, assets: YamlMap, single: boolean, capacity?: Row) {
  const { vals, catalog, now, ledger } = input;
  const orchestrator = vals.has("--self") || vals.get("--role") === "orchestrator";
  const impl = value(vals, "--implementer");
  const author = impl ? models.resolveImplementer(catalog, impl) : undefined;
  if (impl && !author) deferNow("unknown implementing model");
  const high = value(vals, "--risk") === "high" ? 1 : 0;
  const tier = `T${orchestrator ? Number(vals.get("--coordination")) + 1 : Math.min(4, COMPLEXITY.indexOf(value(vals, "--complexity")) + 1 + high * (author ? 2 : 1))}`;
  const floors = models.tierFloors(assets);
  const floor = Number(floors.get(tier));
  const resolve = models.resolver(catalog);
  const clock = { ms: now.ms, offsetMinutes: now.off };
  const history = selectionHistory(ledger, single, capacity);
  const view = models.viewed(assets, history.capacity);
  const adjusted = cooled(view.assets, view.rows, resolve, clock);
  const context: Context = {
    assets: adjusted,
    floor,
    now: clock,
    resolve,
    author,
    emergency: models.emergencyEfforts(catalog),
    avoid: models.avoidMatch(adjusted, resolve),
    paced: floor >= Number(floors.get("T3")),
    ...(orchestrator ? { ladderCap: "high" } : {}),
  };
  return { context, tier, history: history.all, poolId: view.poolId };
}

function unsupportedGroup(group: YamlMap, single: boolean): boolean {
  const name = group.get("name");
  const offered = group.get("models");
  const locks = group.get("exhausted_models");
  // Ranking prints individual lock times in UTC.
  return (
    typeof name !== "string" ||
    name.trim() === "" ||
    (offered !== undefined &&
      (!Array.isArray(offered) || offered.some((mid) => typeof mid !== "string"))) ||
    (locks instanceof Map &&
      [...locks.values()].some(
        (stamp) => typeof stamp !== "string" || !(stamp.endsWith("+00:00") || stamp.endsWith("Z")),
      )) ||
    (group.has("resets_at") &&
      !(
        single &&
        group.get("status") === "ok" &&
        typeof group.get("used_percent") === "number" &&
        typeof group.get("window") === "string"
      )) ||
    group.has("observed_at") ||
    group.has("windows")
  );
}

function checkOptions(assets: YamlMap, single: boolean): void {
  const unsupported = (p: YamlMap) =>
    (p.has("service_tier") && p.get("service_tier") !== "default") ||
    (p.get("status") === "exhausted" && single
      ? ["resets_at", "renews", "windows", "observed_at"]
      : ["resets_at", "resets", "renews", "windows", "observed_at"]
    ).some((key) => p.has(key)) ||
    (p.has("pay_per_use") && typeof p.get("pay_per_use") !== "boolean") ||
    maps(p.get("groups")).some((g) => unsupportedGroup(g, single));
  if (maps(assets.get("providers")).some(unsupported))
    deferNow("selection provider options need Python");
  const prefs = assets.get("preferences");
  const supported =
    "tier_floors models capacity quota_reset_timezone relative_reset_lag_minutes below_tier" +
    (single ? " board ledger selection pay_per_use" : "");
  if (prefs instanceof Map && single) {
    for (const [section, keys] of [
      ["ledger", ["usage_enabled", "repo_aliases"]],
      ["selection", ["receipt_ttl_hours"]],
    ] as const) {
      const values = prefs.get(section);
      if (
        values !== undefined &&
        (!(values instanceof Map) || [...values.keys()].some((key) => !keys.some((k) => k === key)))
      )
        deferNow("selection preferences need Python");
    }
    if (prefs.has("pay_per_use") && prefs.get("pay_per_use") !== "never")
      deferNow("selection billing needs Python");
  }
  if (prefs instanceof Map && [...prefs.keys()].some((key) => !supported.split(" ").includes(key)))
    deferNow("selection preferences need Python");
}

// With only one open offer, reset ordering and successful past selections cannot break a tie.
function ranking(input: Selection, assets: YamlMap, capacity?: Row) {
  const { vals } = input;
  const pairs = pairsOf(vals);
  const view = models.checkedView(assets);
  const pool = (pair: string) => view.poolId(pair.split(":")[0] ?? "");
  const open = pairs.filter(
    (pair) =>
      models.providerState(view.assets, pool(pair), {
        ms: input.now.ms,
        offsetMinutes: input.now.off,
      }).status !== "exhausted",
  );
  const single =
    open.length === 1 && open.length < pairs.length && !vals.has("--implementer") && !capacity;
  checkOptions(assets, single);
  requireExhaustSelectionAssets(assets, input.path);
  const { context, tier, history, poolId } = selectionContext(input, assets, single, capacity);
  const routes = new Map<string, YamlMap>();
  for (const pair of pairs) {
    const route = pair.split(":")[0] ?? "";
    if (route.toLowerCase() === pool(pair).toLowerCase()) continue;
    const shared = models.providerState(context.assets, pool(pair), context.now).pool;
    routes.set(route.toLowerCase(), new Map(shared).set("id", route));
  }
  if (!routes.size) return { context, tier, pairs, aliased: false, history, poolId };
  const providers: YamlValue[] = [];
  for (const row of maps(context.assets.get("providers"))) providers.push(row);
  for (const row of routes.values()) providers.push(row);
  const routed: Context = {
    ...context,
    assets: new Map(context.assets).set("providers", providers),
  };
  return { context: routed, tier, pairs, aliased: true, history, poolId };
}

function checkCalibration(
  input: Selection,
  context: Context,
  scan: Scan,
  history: readonly Row[],
  poolId: (provider: string) => string,
): void {
  if (context.author || history.length === 0) return;
  const cal = calibrated(
    scan.rows.map((row) => ({ ...row, pool: poolId(row.provider) })),
    {
      rows: history,
      assets: context.assets,
      catalog: input.catalog,
      resolve: context.resolve,
      now: input.now.ms,
      complexity: value(input.vals, "--complexity"),
      risk: value(input.vals, "--risk"),
    },
  );
  if (cal.applied || cal.lines.length > 0) deferNow("selection calibration needs Python");
}

function select(input: Selection, run: Run, assets: YamlMap, text: string, capacity?: Row) {
  const { vals } = input;
  if (vals.has("--full") || vals.has("--ui")) deferNow("selection output needs Python");
  const { context, tier, pairs, aliased, history, poolId } = ranking(input, assets, capacity);
  const scan = rank(context, pairs);
  const notes = noteLines(scan.notes);

  if (scan.rows.length === 0) {
    if (aliased) deferNow("alias hold needs Python");
    if (
      scan.notes.some(
        ([, reason]) => reason.includes("exhausted") || reason.startsWith("capacity backoff"),
      )
    )
      return hold(input, run, context, pairs, tier, notes, text);
    if (context.author || scan.notes.some(([, reason]) => reason.endsWith(", skipped")))
      deferNow("selection fallback needs Python");
    const research = notes.some((line) => line.includes("research-unrated.md"));
    const next = research ? "run references/research-unrated.md or ask the user" : "ask the user";
    return finish(run, 2, notes, `no tier match: ${next}`, text);
  }
  if (context.paced) deferNow("selection pacing needs Python");
  if (context.ladderCap !== undefined) {
    const coord = value(vals, "--coordination");
    const self = vals.has("--self") && !run.manual;
    const selected = ladder(scan, tier, context.floor, coord, self);
    return finish(run, 0, selected.lines, selected.action, text);
  }
  checkCalibration(input, context, scan, history, poolId);
  const pending = context.assets.get("followups");
  if (
    !context.author &&
    pending !== undefined &&
    !(
      Array.isArray(pending) &&
      pending.every(
        (f) =>
          f instanceof Map &&
          f.get("kind") === "resume" &&
          !models.truthy(f.get("on_recovery")) &&
          (models.parseTime(f.get("after"), context.now) ?? 0) > context.now.ms,
      )
    )
  )
    deferNow("due follow-ups need Python");
  const pick = dispatchRef(pickable(scan));
  const action = context.author
    ? `dispatch reviewer ${pick} now`
    : `dispatch ${pick} now; choose the reviewer when its step starts`;
  return finish(run, 0, context.author ? [] : notes, action, text);
}

export function redirect(
  input: Selection,
  run: Run,
  assets: YamlMap,
  text: string,
  capacity?: Row,
): Redirect {
  return withSelection(() => select(input, run, assets, text, capacity), input.cwd);
}

export function capacityRedirect(
  input: Omit<Selection, "ledger">,
  provider: string,
  assets: YamlMap,
): (ledger: string, row?: Row) => Redirect {
  return (ledger, row) =>
    redirect({ ...input, ledger }, { provider, scoped: true, manual: false }, assets, "", row);
}
