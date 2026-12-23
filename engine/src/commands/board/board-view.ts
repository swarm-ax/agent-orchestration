// The text report of `board_cmd` over a plans folder that holds plans. Nudge offers, issue flow,
// `--mine`, JSON and whatever needs the ledger, the forge, a write or an unported reader defer.
import { join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import {
  CAP,
  filled,
  more,
  PLAN_LINE_MAX,
  shellQuote,
  shown,
  width,
} from "../../supervision/text.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import { readBoardPlan, seconds, stateKind, type Plan, type Row } from "./board-plans.ts";
import { isMap, own } from "./listing.ts";
import { readJson } from "./read.ts";
import { absent, legacySnapshot, planFile, type BoardEnv } from "./sandbox.ts";
import { checkCaller, clock, STATE } from "./state.ts";

const STALE_HOURS = 24;
const CLOSE_AFTER_DAYS = 2;
const DIGIT = pythonRegex(String.raw`[0-9]`);
const NOT_DIGITS = pythonRegex(String.raw`[^0-9]+`);
/** A leading zero or a range: refs Python matches that equal digit runs do not show. */
const AMBIGUOUS = pythonRegex(String.raw`(?:^|[^0-9])0[0-9]|[0-9]\s*[-–—]\s*#?[0-9]`);
const OFFSET = pythonRegex(String.raw`(?:Z|[+-][0-9]{2}:[0-9]{2})\Z`);

type Status = { plan: Plan; rows: Row[]; path: string; age: number; stale: boolean };
type Ctx = { now: number; full: boolean };
const capped = <T>(ctx: Ctx, items: T[]): (T | string)[] =>
  ctx.full || items.length <= CAP ? items : [...items.slice(0, CAP), more(items.length - CAP)];

function half(value: number): string {
  const tie = Number.isInteger(value * 8) && (value * 100) % 1 === 0.5;
  const even = Math.floor(value * 100);
  return tie ? ((even % 2 === 0 ? even : even + 1) / 100).toFixed(2) : value.toFixed(2);
}

function status(ctx: Ctx, plan: Plan, path: string): Status {
  const rows = plan.rows ?? [];
  const age = Math.max(0, ctx.now - plan.mtime);
  const active =
    rows.length === 0 || rows.some((row) => row.needs === true || stateKind(row.state) !== "done");
  const stale = active && age >= STALE_HOURS * 3600;
  return { plan, rows, path, age: Number(half(age / 3600)), stale };
}

function closeDue(ctx: Ctx, view: Status): boolean {
  if (view.rows.length === 0) return false;
  if (!view.rows.every((row) => row.needs === false && stateKind(row.state) === "done"))
    return false;
  const finished = Math.max(...view.rows.map((row) => seconds(row.updated) ?? view.plan.mtime));
  return ctx.now - finished >= CLOSE_AFTER_DAYS * 86_400;
}

/** `_decision_matches` without the matcher: a row elsewhere that may share a ref defers. */
function peers(all: readonly Plan[], plan: Plan, row: Row): void {
  const keys = (ref: string): string[] =>
    DIGIT.test(ref) ? ref.split(NOT_DIGITS).filter((part) => part !== "") : [ref];
  if (row.ref === "") return;
  const mine = new Set(keys(row.ref));
  if (AMBIGUOUS.test(row.ref)) deferNow("ref ranges need Python");
  for (const other of all)
    for (const found of other.rows ?? [])
      if (AMBIGUOUS.test(found.ref)) deferNow("ref ranges need Python");
      else if (
        (found !== row || other !== plan) &&
        found.ref !== "" &&
        keys(found.ref).some((k) => mine.has(k))
      )
        deferNow("related decision rows need Python");
}

/** `_board_conversations` when there is nothing to recover. */
function noAlerts(pdir: string): void {
  const path = join(pdir, STATE);
  if (absent(path)) return;
  const state = readJson(path);
  const alerts = isMap(state) ? own(state, "alerts") : undefined;
  const at = isMap(state) ? own(state, "observed_at") : undefined;
  if (
    !Array.isArray(alerts) ||
    alerts.length > 0 ||
    typeof at !== "string" ||
    !OFFSET.test(at) ||
    seconds(at) === undefined
  )
    deferNow("conversation recovery needs Python");
}

function itemLine(full: boolean, view: Status, row: Row): string {
  const cell = (value: string) => (value === "" ? "-" : full ? value : shown(value, 50));
  const slug = cell(view.plan.slug);
  const who =
    row.needs === true
      ? "yes, " + cell(row.decision ?? "")
      : row.needs === false
        ? "no"
        : `? (${cell(row.problem)})`;
  const needs = row.group === "needs-owner";
  let line =
    `${slug}: ${cell(row.item)} | ${cell(row.state)} | ${cell(row.ref)} | needs owner: ${who}` +
    ` | ${cell(row.id)}: ${row.group}, ${row.readiness}` +
    (row.blockers.length > 0 && !needs ? ` (${cell(row.blockers[0] ?? "")})` : "");
  if (!needs) return line;
  let route = ` | plan ${shellQuote(view.path)} | item ${row.id}`;
  if (!full && width(line + route) > PLAN_LINE_MAX) {
    if (width(route) > PLAN_LINE_MAX - 80)
      route = " | rerun board with --full or --json for the plan path and item ID";
    line = shown(line, PLAN_LINE_MAX - width(route));
  }
  line += route;
  const summary = view.plan.owner === null ? "" : " | owner: " + cell(view.plan.owner);
  if (full || width(line + summary) <= PLAN_LINE_MAX) return line + summary;
  const hint = " | see --full for owner and related plans";
  return shown(line, PLAN_LINE_MAX - width(hint)) + hint;
}

export function planBoard(
  env: BoardEnv,
  parsed: Parsed,
  pdir: string,
  names: readonly string[],
): SelectionResult {
  const vars = env.env ?? process.env;
  // `AO_BIN_CACHE_DIR` only locates the health record; it does not steer the report.
  const steering = Object.entries(vars).filter(([name]) => name !== "AO_BIN_CACHE_DIR");
  checkCaller(Object.fromEntries(steering), parsed);
  if (names.some(legacySnapshot)) deferNow("legacy thread snapshots need Python");
  const forge = join(resolve(env.cwd, env.assetsPath, ".."), ".forge-states.json");
  if (!absent(forge)) deferNow("forge cache needs Python");
  const now = seconds(clock(parsed, vars).stamp) ?? deferNow("time needs Python");
  const ctx: Ctx = { now, full: parsed.flags.has("--full") };
  const all = names
    .filter(planFile)
    .map((name) => name.slice(0, -3))
    // Python orders by code point, which is UTF-8 byte order.
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map((slug) => readBoardPlan(join(pdir, slug + ".md"), slug));
  const views = all
    .filter((plan) => plan.span && !plan.closed)
    .map((plan) => status(ctx, plan, join(pdir, plan.slug + ".md")));
  if (views.some((view) => view.plan.hasRepo)) deferNow("issue flow needs Python");
  if (views.some((view) => view.stale && view.plan.owner !== null))
    deferNow("nudge offers need Python");
  noAlerts(pdir);
  return report(ctx, all, views);
}

/** `_board_decision` without owner delivery: the one `action:` or `ok:` line. */
function decide(ctx: Ctx, views: readonly Status[], rows: readonly Row[]): string {
  const pending = rows.filter((row) => row.group === "needs-owner").length;
  const due = views.filter((view) => closeDue(ctx, view)).length;
  const noTable = views.filter((view) => view.plan.rows === undefined).length;
  const bad = rows.filter((row) => row.needs === null).length;
  const fixes = [
    ...(noTable > 0 ? [`add an Items table to ${noTable} plan(s)`] : []),
    ...(bad > 0 ? [`fix ${bad} Needs owner cell(s)`] : []),
  ].join(" and ");
  const owner = `bring the ${pending} owner decision(s) to the owner, one line each (SKILL.md Step 7)`;
  const parts = [
    ...(pending > 0 ? [owner] : []),
    ...(fixes === "" ? [] : [`${fixes} (references/supervision.md#items-table)`]),
    ...(due > 0
      ? [`review ${due} finished plan(s) and run orch.py plan close <plan> --note TEXT`]
      : []),
  ];
  return parts.length > 0
    ? "action: " + parts.join("; ")
    : `ok: ${rows.length} item(s) across ${views.length} plan(s); none needs the owner`;
}

function report(ctx: Ctx, all: readonly Plan[], views: readonly Status[]): SelectionResult {
  const rows = views.flatMap((view) => view.rows.map((row) => ({ view, row })));
  const needsOwner = rows.filter(({ row }) => row.group === "needs-owner");
  for (const { view, row } of needsOwner) peers(all, view.plan, row);
  const cell = (value: string | null) =>
    filled(value) ? (ctx.full ? value : shown(value, 50)) : "-";
  const ordered = [...needsOwner, ...rows.filter(({ row }) => row.group !== "needs-owner")];
  const lines = [
    ...ordered.map(({ view, row }) => itemLine(ctx.full, view, row)),
    ...views
      .filter((view) => view.plan.rows === undefined)
      .map((view) => `${cell(view.plan.slug)}: no Items table in Current state`),
  ];
  const closing = views
    .filter((view) => closeDue(ctx, view))
    .map((view) => `close due: ${cell(view.plan.slug)}`);
  const plans = views
    .filter((view) => ctx.full || view.stale)
    .map(
      (view) =>
        `${view.stale ? "stale" : "plan"}: ${cell(view.plan.slug)} | updated ${view.age < 1e4 ? view.age : deferNow("age form needs Python")}h ago` +
        ` | 0 lagging | owner: ${cell(view.plan.owner)}`,
    );
  return handled(0, [
    `board: ${views.length} plan(s), ${rows.length} item(s), ${needsOwner.length} need the owner`,
    ...capped(ctx, closing),
    ...capped(ctx, lines),
    ...capped(ctx, plans),
    decide(
      ctx,
      views,
      rows.map(({ row }) => row),
    ),
  ]);
}
