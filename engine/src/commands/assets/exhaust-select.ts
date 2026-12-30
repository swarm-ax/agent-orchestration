import {
  dispatchRef,
  noteLines,
  pickable,
  rank,
  type Context,
} from "../../commands-routing/rank.ts";
import type { YamlMap, YamlValue } from "../../core/entry.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { deferNow } from "../shared/result.ts";
import { workerHold } from "./exhaust-hold.ts";
import { exhaustLadder, orchestratorHold } from "./exhaust-ladder.ts";
import { manualResetAction } from "./exhaust-ledger.ts";
import { maps, requireExhaustSelectionAssets, withSelection } from "./exhaust-model.ts";
import { dueLines } from "./exhaust-reselect.ts";
import {
  checkCalibration,
  selectionContext,
  type Flags,
  type Row,
  type Selection,
} from "./exhaust-selection-context.ts";
export { COMPLEXITY } from "./exhaust-selection-context.ts";

const value = (flags: Flags, key: string): string => flags.get(key) ?? "";
export const pairsOf = (vals: Flags): string[] =>
  value(vals, "--available")
    .split(",")
    .map((pair) => pair.trim())
    .filter(Boolean);

type Redirect = { rc: number; lines: string[]; text: string };
type Run = { provider: string; scoped: boolean; manual: boolean };

function finish(run: Run, rc: number, lines: string[], action: string, text: string): Redirect {
  const next = run.manual
    ? manualResetAction(run.provider, run.scoped, action)
    : `action: ${action}`;
  return { rc: run.manual ? 3 : rc, lines: [...lines, next], text };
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
  const { context, history, poolId } = selectionContext(input, assets, single, capacity);
  const routes = new Map<string, YamlMap>();
  for (const pair of pairs) {
    const route = pair.split(":")[0] ?? "";
    if (route.toLowerCase() === pool(pair).toLowerCase()) continue;
    const shared = models.providerState(context.assets, pool(pair), context.now).pool;
    routes.set(route.toLowerCase(), new Map(shared).set("id", route));
  }
  if (!routes.size) return { context, pairs, aliased: false, history, poolId };
  const providers: YamlValue[] = [];
  for (const row of maps(context.assets.get("providers"))) providers.push(row);
  for (const row of routes.values()) providers.push(row);
  const routed: Context = {
    ...context,
    assets: new Map(context.assets).set("providers", providers),
  };
  return { context: routed, pairs, aliased: true, history, poolId };
}

function holdWorker(
  input: Selection,
  run: Run,
  assets: YamlMap,
  pairs: string[],
  history: readonly Row[],
  text: string,
): Redirect {
  const { vals } = input;
  if (value(vals, "--implementer") !== "" || run.manual || text === "")
    deferNow("selection hold needs Python");
  const result = workerHold({
    ...input,
    assets,
    pairs,
    history,
    text,
    complexity: value(vals, "--complexity"),
    risk: value(vals, "--risk"),
    ref: value(vals, "--ref") || "current-task",
  });
  return finish(
    run,
    4,
    [...noteLines(result.notes), result.followup.line],
    result.action,
    result.followup.text,
  );
}

function select(input: Selection, run: Run, assets: YamlMap, text: string, capacity?: Row) {
  const { vals } = input;
  if (vals.has("--full") || vals.has("--ui")) deferNow("selection output needs Python");
  const { context, pairs, aliased, history, poolId } = ranking(input, assets, capacity);
  const scan = rank(context, pairs);
  const notes = noteLines(scan.notes);

  if (scan.rows.length === 0) {
    if (
      scan.notes.some(
        ([, reason]) => reason.includes("exhausted") || reason.startsWith("capacity backoff"),
      )
    ) {
      if (context.ladderCap === undefined)
        return holdWorker(input, run, assets, pairs, history, text);
      if (run.manual || text === "") deferNow("selection hold needs Python");
      const held = orchestratorHold(input, context, pairs, text, aliased);
      return finish(run, 4, [...notes, held.followup.line], held.action, held.followup.text);
    }
    if (aliased) deferNow("alias hold needs Python");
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
    const selected = exhaustLadder(scan, context.floor, coord, self, input.cwd, input.path);
    return finish(run, 0, selected.lines, selected.action, text);
  }
  checkCalibration(input, context, scan, history, poolId);
  if (!context.author)
    notes.push(
      ...dueLines({
        catalog: input.catalog,
        assets: context.assets,
        path: input.path,
        pairs,
        now: context.now,
        poolId,
      }),
    );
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
