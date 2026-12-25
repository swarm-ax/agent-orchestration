// The text report of `board_cmd` over a plans folder that holds plans. Nudge offers, issue flow,
// `--mine`, JSON and whatever needs the ledger, the forge, a write or an unported reader defer.
import { join, resolve } from "node:path";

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
import { noAlerts } from "./board-alerts.ts";
import { answersOf, type Asked } from "./board-answers.ts";
import { itemDecisions } from "./board-decisions.ts";
import { seconds, stateKind, type Plan, type Row, type StatePrefixes } from "./board-plans.ts";
import { absent, legacySnapshot, type BoardEnv } from "./sandbox.ts";
import { checkBoardCaller, clock } from "./state.ts";

const STALE_HOURS = 24;
const CLOSE_AFTER_DAYS = 2;

type Status = { plan: Plan; rows: Row[]; path: string; age: number; stale: boolean };
type Ctx = { now: number; parsed: Parsed; full: boolean; folded: StatePrefixes | undefined };
type Line = { view: Status; row: Row; held: boolean };

const capped = <T>(ctx: { full: boolean }, items: T[]): (T | string)[] =>
  ctx.full || items.length <= CAP ? items : [...items.slice(0, CAP), more(items.length - CAP)];

function half(value: number): string {
  const tie = Number.isInteger(value * 8) && (value * 100) % 1 === 0.5;
  const even = Math.floor(value * 100);
  return tie ? ((even % 2 === 0 ? even : even + 1) / 100).toFixed(2) : value.toFixed(2);
}

function status(ctx: Ctx, plan: Plan, path: string): Status {
  const rows = plan.rows ?? [];
  const age = Math.max(0, ctx.now - plan.mtime);
  const open = (row: Row) =>
    !plan.held.has(row.id) && (row.needs === true || stateKind(row.state, ctx.folded) !== "done");
  const active = !plan.paused && (rows.length === 0 || rows.some(open));
  const stale = active && age >= STALE_HOURS * 3600;
  return { plan, rows, path, age: Number(half(age / 3600)), stale };
}

function closeDue(ctx: Ctx, view: Status): boolean {
  if (view.rows.length === 0 || view.plan.holds.length > 0) return false;
  const done = (row: Row) => stateKind(row.state, ctx.folded) === "done";
  if (!view.rows.every((row) => row.needs === false && done(row))) return false;
  const finished = Math.max(...view.rows.map((row) => seconds(row.updated) ?? view.plan.mtime));
  return ctx.now - finished >= CLOSE_AFTER_DAYS * 86_400;
}

const cellOf = (full: boolean) => (value: string | null) =>
  filled(value) ? (full ? value : shown(value, 50)) : "-";

/** The route, the earlier decision and the other rows of a row that waits on the owner. */
function ownerLine(full: boolean, view: Status, row: Row, asked: Asked, start: string): string {
  const cell = cellOf(full);
  let line = start;
  let route = ` | plan ${shellQuote(view.path)} | item ${row.id}`;
  if (!full && width(line + route) > PLAN_LINE_MAX) {
    if (width(route) > PLAN_LINE_MAX - 80)
      route = " | rerun board with --full or --json for the plan path and item ID";
    line = shown(line, PLAN_LINE_MAX - width(route));
  }
  line += route;
  if (asked.earlier !== undefined) line += " | earlier decision: " + asked.earlier;
  let summary = view.plan.owner === null ? "" : " | owner: " + cell(view.plan.owner);
  const labels = asked.peers
    .filter((peer) => !peer.plan.closed)
    .map(
      ({ plan, row: other }) =>
        `${cell(plan.slug)}/${cell(other.id)}` +
        (plan.owner === null ? "" : ` (${cell(plan.owner)})`),
    );
  if (labels.length > 0) summary += " | also: " + capped({ full }, labels).join(", ");
  if (full || width(line + summary) <= PLAN_LINE_MAX) return line + summary;
  const hint = " | see --full for owner and related plans";
  return shown(line, PLAN_LINE_MAX - width(hint)) + hint;
}

function itemLine(full: boolean, { view, row, held }: Line, asked: Asked | undefined): string {
  const cell = cellOf(full);
  const who =
    asked?.reuse !== undefined
      ? "answer available, " + cell(asked.reuse)
      : row.needs === true
        ? "yes, " + cell(row.decision)
        : row.needs === false
          ? "no"
          : `? (${cell(row.problem)})`;
  const needs = row.group === "needs-owner";
  let line =
    `${cell(view.plan.slug)}: ${cell(row.item)} | ${cell(row.state)} | ${cell(row.ref)} | needs owner: ${who}` +
    ` | ${cell(row.id)}: ${row.group}, ${held ? "blocked" : row.readiness}` +
    (row.blockers.length > 0 && !needs ? ` (${cell(row.blockers[0] ?? "")})` : "");
  if (held) line += " | paused";
  else if (asked !== undefined) line = ownerLine(full, view, row, asked, line);
  const last = needs ? undefined : itemDecisions(row)?.at(-1);
  if (last === undefined) return line;
  const said = ` | owner decision: ${cell(last.text)}`;
  if (!full && width(line + said) > PLAN_LINE_MAX) line = shown(line, PLAN_LINE_MAX - width(said));
  return line + said;
}

export function planBoard(
  env: BoardEnv,
  parsed: Parsed,
  pdir: string,
  names: readonly string[],
  folded: StatePrefixes | undefined,
  read: () => readonly Plan[],
  advisory?: string,
): SelectionResult {
  const vars = env.env ?? process.env;
  checkBoardCaller(vars, parsed);
  if (names.some(legacySnapshot)) deferNow("legacy thread snapshots need Python");
  const forge = join(resolve(env.cwd, env.assetsPath, ".."), ".forge-states.json");
  if (!absent(forge)) deferNow("forge cache needs Python");
  const now = seconds(clock(parsed, vars).stamp) ?? deferNow("time needs Python");
  const ctx: Ctx = { now, parsed, full: parsed.flags.has("--full"), folded };
  const all = read();
  const views = all
    .filter((plan) => plan.span && !plan.closed)
    .map((plan) => status(ctx, plan, join(pdir, plan.slug + ".md")));
  if (views.some((view) => view.plan.hasRepo)) deferNow("issue flow needs Python");
  if (views.some((view) => view.stale && view.plan.owner !== null))
    deferNow("nudge offers need Python");
  noAlerts(pdir);
  return report(ctx, all, views, advisory);
}

type Counts = { due: number; reuse: boolean };

const lacksTable = (view: Status): boolean =>
  view.plan.rows === undefined && view.plan.holds.length === 0;

/** `_board_decision` without owner delivery: the one `action:` or `ok:` line. */
function decision(ctx: Ctx, views: readonly Status[], lines: readonly Line[], counts: Counts) {
  const due = views.filter((view) => closeDue(ctx, view)).length;
  const noTable = views.filter(lacksTable).length;
  const bad = lines.filter(({ row }) => row.needs === null).length;
  const fixes = [
    ...(noTable > 0 ? [`add an Items table to ${noTable} plan(s)`] : []),
    ...(bad > 0 ? [`fix ${bad} Needs owner cell(s)`] : []),
  ].join(" and ");
  const reuse = "reuse decision(s) via the listed decide commands before asking the owner";
  const owner = `bring the ${counts.due} owner decision(s) to the owner, one line each (SKILL.md Step 7)`;
  const parts = [
    ...new Set(views.flatMap((view) => view.plan.holds)),
    ...(counts.reuse ? [reuse] : []),
    ...(counts.due > 0 ? [owner] : []),
    ...(fixes === "" ? [] : [`${fixes} (references/supervision.md#items-table)`]),
    ...(due > 0
      ? [`review ${due} finished plan(s) and run orch.py plan close <plan> --note TEXT`]
      : []),
  ];
  return parts.length > 0
    ? "action: " + parts.join("; ")
    : `ok: ${lines.length} item(s) across ${views.length} plan(s); none needs the owner`;
}

function report(
  ctx: Ctx,
  all: readonly Plan[],
  views: readonly Status[],
  advisory?: string,
): SelectionResult {
  const rows = views.flatMap((view) =>
    view.rows.map((row): Line => ({ view, row, held: view.plan.held.has(row.id) })),
  );
  const needsOwner = rows.filter(({ row }) => row.group === "needs-owner");
  const pending = needsOwner.filter((line) => !line.held);
  const { asked, commands, days } = answersOf(ctx.parsed, all, views, pending);
  const cell = cellOf(ctx.full);
  const ordered = [...needsOwner, ...rows.filter(({ row }) => row.group !== "needs-owner")];
  const lines = [
    ...ordered.map((line) => itemLine(ctx.full, line, asked.get(line.row))),
    ...views.filter(lacksTable).map((v) => `${cell(v.plan.slug)}: no Items table in Current state`),
  ];
  const apply = (command: string) =>
    !ctx.full && width("apply: " + command) > PLAN_LINE_MAX
      ? "apply: rerun with --full for the decide command"
      : "apply: " + command;
  const earlier = [...days].map(
    ([day, count]) => `note: earlier decision ${day} may apply (${count} item(s))`,
  );
  const closing = views.filter((view) => closeDue(ctx, view)).map((view) => view.plan.slug);
  const plans = views
    .filter((view) => ctx.full || view.stale)
    .map(
      (view) =>
        `${view.stale ? "stale" : "plan"}: ${cell(view.plan.slug)} | updated ${view.age < 1e4 ? view.age : deferNow("age form needs Python")}h ago` +
        ` | 0 lagging | owner: ${cell(view.plan.owner)}`,
    );
  const due = pending.length - commands.size;
  return handled(0, [
    `board: ${views.length} plan(s), ${rows.length} item(s), ${due} need the owner`,
    ...capped(ctx, closing).map((name) => `close due: ${cell(name)}`),
    ...capped(ctx, [...commands.values()]).map(apply),
    ...capped(ctx, earlier),
    ...capped(ctx, lines),
    ...capped(ctx, plans),
    ...(advisory === undefined ? [] : ["note: " + advisory]),
    decision(ctx, views, rows, { due, reuse: commands.size > 0 }),
  ]);
}
