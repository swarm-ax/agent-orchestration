// Project the plan board for text output, publication, and JSON pagination.
import { join } from "node:path";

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
import { contextNotes } from "./board-advisories.ts";
import { answersOf, type Asked } from "./board-answers.ts";
import { itemDecisions, withProposal, type Proposal } from "./board-decisions.ts";
import {
  ageText,
  seconds,
  stateKind,
  type Plan,
  type Row,
  type StatePrefixes,
} from "./board-plans.ts";
import {
  DEFAULT_ASSETS,
  prepareDelivery,
  prepareNudgeQualityLedger,
  skillVersionNotes,
  type NudgeQualityLedger,
  type OwnerOpts,
} from "./owner-delivery.ts";
import { legacySnapshot, type BoardEnv } from "./sandbox.ts";
import { checkBoardCaller, clock } from "./state.ts";

type Parsed = import("./args.ts").Parsed;

const STALE_HOURS = 24;
const CLOSE_AFTER_DAYS = 2;
const FORGE_NOTE = "forge reconciliation incomplete (unresolved refs or unavailable access)";

export type ReconcileResult = {
  lagIdsByPlan: ReadonlyMap<string, ReadonlySet<string>>;
  openDonePlans: ReadonlySet<string>;
  incompletePlans?: ReadonlySet<string> | undefined;
  notes: string[];
  flowLines: string[];
  flowActions: string[];
  proposal?: Proposal | null | undefined;
  commitStates?: () => void;
  /** Stores the observations. When that fails, what Python reports instead. */
  save?: () => Pick<ReconcileResult, "notes" | "flowLines" | "proposal"> | undefined;
};
type Reconcile = (
  views: readonly BoardStatus[],
  nowIso: string,
  statesOnly?: boolean,
) => ReconcileResult;

export type BoardStatus = { plan: Plan; rows: Row[]; path: string; age: number; stale: boolean };
export type BoardProjection = {
  views: readonly BoardStatus[];
  skipped: number;
  needsOwner: number;
  asked: ReadonlyMap<Row, Asked>;
  close: string[];
  decision: string;
  advisory: string | undefined;
  backlog: readonly string[];
  stalledConversations?: readonly BoardAlert[] | undefined;
  lagIdsByPlan?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  incompletePlans?: ReadonlySet<string> | undefined;
  nudgeByPlan?: ReadonlyMap<string, { key: string; thread: string; action: string }> | undefined;
  extraNotes?: readonly string[] | undefined;
  donePrefix?: string | undefined;
};
type PublishOutcome = SelectionResult | { readonly notes: readonly string[] } | undefined;
type PublishFn = (
  projection: BoardProjection,
  beforeWrite?: () => SelectionResult | undefined,
  afterWrite?: () => SelectionResult | undefined,
) => PublishOutcome;
type RenderPage = (projection: BoardProjection) => SelectionResult;
type BoardAlert = Record<string, unknown> & {
  plan: string;
  item: string;
  thread: string | null;
  classification: string;
  owning_thread: string | null;
  observed_at: string;
};
export type AlertHook = {
  read: (
    pdir: string,
    plans: readonly Plan[],
    folded: StatePrefixes | undefined,
  ) => { alerts: BoardAlert[]; note: string | undefined };
  format: (alerts: readonly BoardAlert[], now: number, full: boolean) => string[];
};
export type NudgeOpts = {
  timezone: string;
  usageLedgerEnabled: boolean;
  nudgeDay: (nowIso: string, timezone?: string) => string;
  preflightBoardNudgeState?: (pdir: string, claim: boolean) => void;
  nudgeCandidates: (
    plans: readonly {
      name: string;
      stale: boolean;
      lagCount: number;
      owningThread: string | null;
    }[],
    day: string,
    ctx: {
      cwd: string;
      pdir: string;
      assetsPath?: string | undefined;
      defaultAssetsPath?: string | undefined;
      plansDir?: string | undefined;
    },
  ) => readonly {
    name: string;
    key: string;
    thread: string;
    reason: "lag" | "stale";
    action: string;
  }[];
  boardNudges: (
    candidates: readonly {
      name: string;
      key: string;
      thread: string;
      reason: "lag" | "stale";
      action: string;
    }[],
    day: string,
    pdir: string,
    claim: boolean,
    lineLimit: number | undefined,
    nowIso?: string,
    qualityLedger?: NudgeQualityLedger,
  ) =>
    | {
        kind: "ok";
        nudges: readonly {
          name: string;
          key: string;
          thread: string;
          reason: "lag" | "stale";
          action: string;
        }[];
        extra: number;
        note: string | undefined;
      }
    | { kind: "error"; action: string };
  nudgeDecisionPart: (
    claim: boolean,
    hasNudges: boolean,
    note: string | undefined,
    claimCommand: string,
  ) => string | undefined;
  formatNudgeLines: (
    nudges: readonly {
      name: string;
      key: string;
      thread: string;
      reason: "lag" | "stale";
      action: string;
    }[],
    extra: number,
    full: boolean,
  ) => string[];
};
type NudgeState = {
  lines: string[];
  note: string | undefined;
  action: string | undefined;
  byPlan?: ReadonlyMap<string, { key: string; thread: string; action: string }> | undefined;
};
type Ctx = {
  now: number;
  nowIso: string;
  parsed: Parsed;
  full: boolean;
  folded: StatePrefixes | undefined;
  page: RenderPage | undefined;
  structured: boolean;
  donePrefix: string;
  contextNotes: () => string[];
  rec?: ReconcileResult | undefined;
  nudge?: NudgeState | undefined;
};
type Line = { view: BoardStatus; row: Row; held: boolean };

const capped = <T>(ctx: { full: boolean }, items: T[]): (T | string)[] =>
  ctx.full || items.length <= CAP ? items : [...items.slice(0, CAP), more(items.length - CAP)];

function half(value: number): string {
  const tie = Number.isInteger(value * 8) && (value * 100) % 1 === 0.5;
  const even = Math.floor(value * 100);
  return tie ? ((even % 2 === 0 ? even : even + 1) / 100).toFixed(2) : value.toFixed(2);
}

function status(ctx: Ctx, plan: Plan, path: string): BoardStatus {
  const rows = plan.rows ?? [];
  const whole = Math.floor(ctx.now) - Math.floor(plan.mtime);
  const micros = (at: number) => Math.round((at - Math.floor(at)) * 1e6);
  const age = Math.max(0, whole + (micros(ctx.now) - micros(plan.mtime)) / 1e6);
  const open = (row: Row) =>
    !plan.held.has(row.id) && (row.needs === true || stateKind(row.state, ctx.folded) !== "done");
  const active = !plan.paused && (rows.length === 0 || rows.some(open));
  const stale = active && age >= STALE_HOURS * 3600;
  return { plan, rows, path, age: Number(half(age / 3600)), stale };
}

function closeDue(ctx: Ctx, view: BoardStatus): boolean {
  if (view.rows.length === 0 || view.plan.holds.length > 0) return false;
  if (ctx.rec?.openDonePlans.has(view.plan.slug) === true) return false;
  const done = (row: Row) => stateKind(row.state, ctx.folded) === "done";
  if (!view.rows.every((row) => row.needs === false && done(row))) return false;
  const finished = Math.max(...view.rows.map((row) => seconds(row.updated) ?? view.plan.mtime));
  return ctx.now - finished >= CLOSE_AFTER_DAYS * 86_400;
}

const cellOf = (full: boolean) => (value: string | null) =>
  filled(value) ? (full ? value : shown(value, 50)) : "-";

/** The route, the earlier decision and the other rows of a row that waits on the owner. */
function ownerLine(
  full: boolean,
  view: BoardStatus,
  row: Row,
  asked: Asked,
  start: string,
): string {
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

const whoText = (full: boolean, row: Row, asked: Asked | undefined, reported: boolean): string => {
  const cell = cellOf(full);
  if (asked?.reuse !== undefined) return "answer available, " + cell(asked.reuse);
  if (reported) return "yes, already reported" + (full ? `: ${cell(row.decision)}` : "");
  return row.needs === true
    ? "yes, " + cell(row.decision)
    : row.needs === false
      ? "no"
      : `? (${cell(row.problem)})`;
};

function itemLine(
  full: boolean,
  { view, row, held }: Line,
  asked: Asked | undefined,
  reported: boolean,
  lag = false,
): string {
  const cell = cellOf(full);
  const needs = row.group === "needs-owner";
  const grp = lag && !needs ? "done" : row.group;
  let line =
    `${cell(view.plan.slug)}: ${cell(row.item)} | ${cell(row.state)} | ${cell(row.ref)} | needs owner: ${whoText(full, row, asked, reported)}` +
    ` | ${cell(row.id)}: ${grp}, ${held ? "blocked" : row.readiness}${lag ? " (forge done)" : ""}` +
    (row.blockers.length > 0 && !needs ? ` (${cell(row.blockers[0] ?? "")})` : "");
  if (held) line += " | paused";
  else if (asked !== undefined) line = ownerLine(full, view, row, asked, line);
  const last = needs ? undefined : itemDecisions(row)?.at(-1);
  if (last === undefined) return line;
  const said = ` | owner decision: ${cell(last.text)}`;
  if (!full && width(line + said) > PLAN_LINE_MAX) line = shown(line, PLAN_LINE_MAX - width(said));
  return line + said;
}

function claimBoardCommand(parsed: Parsed): string {
  const keep = ["--mine", "--plans-dir", "--assets", "--now", "--forge-repo"];
  const parts = [
    "orch.py",
    "board",
    "--nudge",
    ...(parsed.flags.has("--reconcile") ? ["--reconcile"] : []),
    ...(parsed.flags.has("--exceptions") ? ["--json", "--exceptions"] : []),
    ...(parsed.flags.has("--full") ? ["--full"] : []),
    ...keep.flatMap((f) => {
      const value = parsed.flags.get(f);
      return typeof value === "string" ? [f, value] : [];
    }),
  ];
  return parts.map(shellQuote).join(" ");
}

function nudgeCommandContext(ctx: Ctx, env: BoardEnv, pdir: string) {
  const flagStr = (name: string): string | undefined => {
    const value = ctx.parsed.flags.get(name);
    return typeof value === "string" ? value : undefined;
  };
  const vars = env.env ?? process.env;
  const assetsPath = flagStr("--assets");
  const envAssets = vars["AGENT_ORCHESTRATION_ASSETS"];
  const defaultAssetsPath =
    assetsPath === undefined
      ? undefined
      : envAssets !== undefined && envAssets !== ""
        ? envAssets
        : join(vars["HOME"] ?? "", DEFAULT_ASSETS);
  return { cwd: env.cwd, pdir, assetsPath, defaultAssetsPath, plansDir: flagStr("--plans-dir") };
}

function preflightNudges(
  ctx: Ctx,
  env: BoardEnv,
  pdir: string,
  views: readonly BoardStatus[],
  opts: NudgeOpts,
  day: string,
): void {
  const maybeEligible = views.filter(
    (v) => v.plan.owner !== null && (v.stale || v.rows.some((r) => r.ref !== "")),
  );
  if (maybeEligible.length === 0) return;
  opts.nudgeCandidates(
    maybeEligible.map((v) => ({
      name: v.plan.slug,
      stale: v.stale,
      lagCount: v.rows.some((r) => r.ref !== "") ? 1 : 0,
      owningThread: v.plan.owner,
    })),
    day,
    nudgeCommandContext(ctx, env, pdir),
  );
  opts.preflightBoardNudgeState?.(pdir, ctx.parsed.flags.has("--nudge"));
}

function resolveNudges(
  ctx: Ctx,
  env: BoardEnv,
  pdir: string,
  views: readonly BoardStatus[],
  opts: NudgeOpts | undefined,
  lagIdsByPlan?: ReadonlyMap<string, ReadonlySet<string>>,
  pre?: { day: string; qualityLedger: NudgeQualityLedger | undefined },
): NudgeState | SelectionResult {
  const lagCountOf = (view: BoardStatus): number => lagIdsByPlan?.get(view.plan.slug)?.size ?? 0;
  const eligible = views.filter(
    (view) => view.plan.owner !== null && (view.stale || lagCountOf(view) > 0),
  );
  if (eligible.length === 0) return { lines: [], note: undefined, action: undefined };
  const claim = ctx.parsed.flags.has("--nudge");
  if (opts === undefined) return { lines: [], note: undefined, action: undefined };
  const qualityLedger =
    pre !== undefined
      ? pre.qualityLedger
      : claim && opts.usageLedgerEnabled
        ? prepareNudgeQualityLedger(env, pdir)
        : undefined;
  const day = pre !== undefined ? pre.day : opts.nudgeDay(ctx.nowIso, opts.timezone);
  const candidates = opts.nudgeCandidates(
    eligible.map((view) => ({
      name: view.plan.slug,
      stale: view.stale,
      lagCount: lagCountOf(view),
      owningThread: view.plan.owner,
    })),
    day,
    nudgeCommandContext(ctx, env, pdir),
  );
  const res = opts.boardNudges(
    candidates,
    day,
    pdir,
    claim,
    ctx.full || ctx.structured ? undefined : CAP,
    ctx.nowIso,
    qualityLedger,
  );
  if (res.kind === "error") return handled(1, [`error: 1 problem(s); action: ${res.action}`]);
  const byPlan = new Map<string, { key: string; thread: string; action: string }>();
  for (const nudge of res.nudges) {
    byPlan.set(nudge.name, { key: nudge.key, thread: nudge.thread, action: nudge.action });
  }
  return {
    lines: opts.formatNudgeLines(res.nudges, res.extra, ctx.full),
    note: res.note,
    action: opts.nudgeDecisionPart(
      claim,
      res.nudges.length > 0,
      res.note,
      claimBoardCommand(ctx.parsed),
    ),
    byPlan,
  };
}

function runPlainSections(
  ctx: Ctx,
  env: BoardEnv,
  vars: NodeJS.ProcessEnv,
  pdir: string,
  all: readonly Plan[],
  views: readonly BoardStatus[],
  owner: OwnerOpts | undefined,
  flow: Flow | undefined,
  rank: Rank | undefined,
  nudgeOpts: NudgeOpts | undefined,
): {
  flowed: ReturnType<Flow>;
  ranked: ReturnType<Rank> | undefined;
  preVer?: ReturnType<typeof skillVersionNotes> | undefined;
  early?: SelectionResult;
} {
  const flowed = flow?.(
    views.map((view) => view.plan),
    ctx.now,
  ) ?? { lines: [], actions: [] };
  // A reconciliation has written its caches by now, so it never ranks: nothing may defer then.
  const ranked = rank?.(owner === undefined ? all : views.map((view) => view.plan), ctx.nowIso);
  const willNudge =
    ctx.parsed.flags.has("--nudge") && views.some((v) => v.stale && v.plan.owner !== null);
  let preVer: ReturnType<typeof skillVersionNotes> | undefined;
  if (willNudge) {
    preflightReconcile(ctx, all, views);
    if (owner !== undefined && ctx.page === undefined) {
      preVer = skillVersionNotes(vars, ctx.parsed, pdir, owner, views.length > 0);
      if (preVer.kind === "exit") return { flowed, ranked, early: preVer.result };
    }
  }
  const nudged = resolveNudges(ctx, env, pdir, views, nudgeOpts);
  if ("kind" in nudged) return { flowed, ranked, early: nudged };
  ctx.nudge = nudged;
  return { flowed, ranked, preVer };
}

function runReconcileSection(
  ctx: Ctx,
  env: BoardEnv,
  pdir: string,
  all: readonly Plan[],
  views: readonly BoardStatus[],
  reconcile: Reconcile,
  nudgeOpts: NudgeOpts | undefined,
): SelectionResult | undefined {
  preflightReconcile(ctx, all, views);
  let preNudge: { day: string; qualityLedger: NudgeQualityLedger | undefined } | undefined;
  if (nudgeOpts !== undefined && views.some((v) => v.plan.owner !== null)) {
    const day = nudgeOpts.nudgeDay(ctx.nowIso, nudgeOpts.timezone);
    const qualityLedger =
      ctx.parsed.flags.has("--nudge") && nudgeOpts.usageLedgerEnabled
        ? prepareNudgeQualityLedger(env, pdir)
        : undefined;
    preflightNudges(ctx, env, pdir, views, nudgeOpts, day);
    preNudge = { day, qualityLedger };
  }
  const rec = reconcile(views, ctx.nowIso);
  ctx.rec = rec;
  if (nudgeOpts !== undefined) {
    const nudged = resolveNudges(ctx, env, pdir, views, nudgeOpts, rec.lagIdsByPlan, preNudge);
    if ("kind" in nudged) return nudged;
    ctx.nudge = nudged;
  }
  return undefined;
}

export function planBoard(
  env: BoardEnv,
  parsed: Parsed,
  pdir: string,
  names: readonly string[],
  folded: StatePrefixes | undefined,
  read: () => readonly Plan[],
  advisory?: string,
  owner?: OwnerOpts,
  children?: Children,
  page?: RenderPage,
  flow?: Flow,
  rank?: Rank,
  nudgeOpts?: NudgeOpts,
  publish?: PublishFn,
  alertHook?: AlertHook,
  donePrefix = "done",
  // One record: a compiled build throws when `undefined` reaches a parameter typed as a
  // function with an optional argument, so `Reconcile` is never passed on its own.
  reconciliation?: { run: Reconcile; preference: boolean },
): SelectionResult {
  const vars = env.env ?? process.env;
  checkBoardCaller(vars, parsed);
  if (names.some(legacySnapshot)) deferNow("legacy thread snapshots need Python");
  const nowIso = clock(parsed, vars).stamp;
  const now = seconds(nowIso) ?? deferNow("time needs Python");
  const all = read();
  const ctx: Ctx = {
    now,
    nowIso,
    parsed,
    full: parsed.flags.has("--full"),
    folded,
    page,
    donePrefix,
    structured: page !== undefined || publish !== undefined,
    contextNotes:
      publish === undefined
        ? () =>
            contextNotes(
              env,
              (thread) =>
                all
                  .filter((plan) => plan.span && !plan.closed && plan.owner === thread)
                  .map((plan) => join(pdir, plan.slug + ".md")),
              nowIso,
            )
        : () => [],
  };
  const views = all
    .filter(
      (plan) => plan.span && !plan.closed && (owner === undefined || plan.owner === owner.mine),
    )
    .map((plan) => status(ctx, plan, join(pdir, plan.slug + ".md")));
  const health = children?.(all, folded, nowIso) ?? { lines: [], action: null };
  const alertRead = readAlertAction(ctx, pdir, views, alertHook);
  if (reconciliation !== undefined) {
    return reportReconciled(
      { ctx, env, vars, pdir, all, views, advisory, owner, publish, alertRead, alertHook },
      health,
      reconciliation.run,
      nudgeOpts,
      reconciliation.preference,
    );
  }
  const plain = runPlainSections(ctx, env, vars, pdir, all, views, owner, flow, rank, nudgeOpts);
  if (plain.early !== undefined) return plain.early;
  return report(
    ctx,
    pdir,
    vars,
    all,
    views,
    advisory,
    owner,
    {
      lines: [...plain.flowed.lines, ...(plain.ranked?.lines ?? []), ...health.lines],
      action: health.action,
      proposal: plain.ranked?.proposal,
      flowActions: plain.flowed.actions,
    },
    publish,
    plain.preVer,
    alertRead,
    alertHook,
  );
}

type BoardReport = {
  ctx: Ctx;
  env: BoardEnv;
  vars: NodeJS.ProcessEnv;
  pdir: string;
  all: readonly Plan[];
  views: readonly BoardStatus[];
  advisory: string | undefined;
  owner: OwnerOpts | undefined;
  publish: PublishFn | undefined;
  alertRead: ReturnType<typeof readAlertAction>;
  alertHook: AlertHook | undefined;
};

function preflightClaimDelivery(
  ctx: Ctx,
  pdir: string,
  all: readonly Plan[],
  views: readonly BoardStatus[],
  owner: OwnerOpts,
): void {
  const lines = views.flatMap((view) =>
    view.rows
      .filter((row) => row.group === "needs-owner")
      .map((row) => ({ view, row, held: view.plan.held.has(row.id) })),
  );
  const { commands } = answersOf(
    ctx.parsed,
    all,
    views,
    // New objects: scriptc refuses to narrow a written `Line` in place (SC6001).
    lines.flatMap(({ view, row, held }) => (held ? [] : [{ view, row }])),
  );
  const pending = deliveryRows(lines, commands);
  prepareDelivery(pdir, pending, ctx.now, ctx.nowIso, owner, ctx.full ? undefined : CAP, true);
}

function reconcileVersion({ ctx, vars, pdir, views, owner }: BoardReport, preference: boolean) {
  return preference && owner !== undefined && (!ctx.structured || owner.ackVersion !== undefined)
    ? skillVersionNotes(vars, ctx.parsed, pdir, owner, views.length > 0, true)
    : undefined;
}

function reportReconciled(
  board: BoardReport,
  health: Health,
  reconcile: Reconcile,
  nudgeOpts: NudgeOpts | undefined,
  preference: boolean,
): SelectionResult {
  const { ctx, env, vars, pdir, all, views, advisory, owner, publish, alertRead, alertHook } =
    board;
  const preVer = reconcileVersion(board, preference);
  if (preVer?.kind === "exit") {
    reconcile(views, ctx.nowIso, true).commitStates?.();
    preVer.lockRefusal?.();
    return preVer.result;
  }
  if (preference && !ctx.structured && owner !== undefined && ctx.parsed.flags.has("--nudge"))
    preflightClaimDelivery(ctx, pdir, all, views, owner);
  const early = runReconcileSection(ctx, env, pdir, all, views, reconcile, nudgeOpts);
  if (early !== undefined) {
    ctx.rec?.commitStates?.();
    return early;
  }
  const section: ReportSection = {
    lines: [...(ctx.rec?.flowLines ?? []), ...health.lines],
    action: health.action,
    proposal: ctx.rec?.proposal,
  };
  let settled = false;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    const unsaved = ctx.rec?.save?.();
    if (ctx.rec === undefined || unsaved === undefined) return;
    ctx.rec = { ...ctx.rec, ...unsaved };
    section.lines = [...unsaved.flowLines, ...health.lines];
    section.proposal = unsaved.proposal;
  };
  const result = report(
    ctx,
    pdir,
    vars,
    all,
    views,
    advisory,
    owner,
    section,
    publish,
    preVer,
    alertRead,
    alertHook,
    settle,
  );
  // A report that ended before its own effects, as a refusal does, still stores what it read.
  if (result.kind !== "defer") settle();
  return result;
}

function preflightReconcile(ctx: Ctx, all: readonly Plan[], views: readonly BoardStatus[]): void {
  for (const v of views) {
    closeDue(ctx, v);
    for (const r of v.rows) if (r.group !== "needs-owner") itemDecisions(r);
  }
  const pend = views.flatMap((v) =>
    v.rows.flatMap((row) =>
      row.group === "needs-owner" && !v.plan.held.has(row.id) ? [{ view: v, row }] : [],
    ),
  );
  answersOf(ctx.parsed, all, views, pend);
}

type Counts = {
  due: number;
  unchanged: number;
  reuse: boolean;
  acknowledged: boolean;
  acked: boolean;
  /** The child-health action, after every other part but the filing proposal. */
  advice: string | null;
  proposal?: Proposal | null | undefined;
  alertAction?: string | undefined;
  flowActions?: readonly string[] | undefined;
};
type Health = { lines: readonly string[]; action: string | null };
/** One type for the writer and the reader: a compiled build copies an object between layouts. */
type ReportSection = Health & {
  proposal?: Proposal | null | undefined;
  flowActions?: readonly string[] | undefined;
  alertAction?: string | undefined;
  stalledConversations?: readonly BoardAlert[] | undefined;
  extraNotes?: readonly string[] | undefined;
};
/** The issue flow lines of the listed plans, `now` in seconds. */
export type Flow = (plans: readonly Plan[], now: number) => { lines: string[]; actions: string[] };
/** The ranking lines and filing proposal; `plans` are every plan of the board, `now` its clock. */
export type Rank = (
  plans: readonly Plan[],
  now: string,
  preview?: Uint8Array,
  lagIdsByPlan?: ReconcileResult["lagIdsByPlan"],
  ledger?: ReturnType<typeof import("./extras-ledger.ts").rankingRows>,
) => { lines: readonly string[]; proposal: Proposal | null };
export type Children = (
  plans: readonly Plan[],
  folded: StatePrefixes | undefined,
  now: string,
) => Health;

const lacksTable = (view: BoardStatus): boolean =>
  view.plan.rows === undefined && view.plan.holds.length === 0;

/** `_board_decision`: the one `action:` or `ok:` line. */
function decision(ctx: Ctx, views: readonly BoardStatus[], lines: readonly Line[], counts: Counts) {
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
    ...(counts.acked ? ["read the skill update and follow the acknowledgement above"] : []),
    ...(ctx.nudge?.action === undefined ? [] : [ctx.nudge.action]),
    ...(counts.advice === null ? [] : [counts.advice]),
    ...(ctx.rec?.flowActions ?? counts.flowActions ?? []),
    ...(counts.alertAction === undefined ? [] : [counts.alertAction]),
  ];
  const all = withProposal(parts, counts.proposal, ctx.full);
  if (all.length > 0) return "action: " + all.join("; ");
  if (counts.acknowledged)
    return `action: none; version acknowledged, ${counts.unchanged} unchanged owner decision(s) already reported`;
  if (counts.unchanged > 0)
    return `ok: ${counts.unchanged} unchanged owner decision(s) already reported`;
  return `ok: ${lines.length} item(s) across ${views.length} plan(s); none needs the owner`;
}

function ackLineOf(full: boolean, ack: string | undefined): string[] {
  if (ack === undefined) return [];
  const line = "acknowledge: " + ack;
  const hint = "acknowledge: rerun board with --full to show the acknowledgement command";
  return [!full && width(line) > PLAN_LINE_MAX ? hint : line];
}

function deliveryRows(lines: readonly Line[], commands: ReadonlyMap<string, string>) {
  return lines
    .filter((l) => !commands.has(`${l.row.id} ${l.view.plan.slug}`))
    .map((l) => ({ slug: l.view.plan.slug, row: l.row, held: l.held }));
}

function prepareOwnerSection(
  ctx: Ctx,
  vars: NodeJS.ProcessEnv,
  pdir: string,
  owner: OwnerOpts | undefined,
  tracked: boolean,
  needsOwner: readonly Line[],
  commands: ReadonlyMap<string, string>,
  preVer?: ReturnType<typeof skillVersionNotes>,
) {
  if (owner === undefined) return undefined;
  const ver = preVer ?? skillVersionNotes(vars, ctx.parsed, pdir, owner, tracked);
  if (ver.kind === "exit") return { exit: ver.result };
  const del = prepareDelivery(
    pdir,
    deliveryRows(needsOwner, commands),
    ctx.now,
    ctx.nowIso,
    owner,
    ctx.full || ctx.structured ? undefined : CAP,
  );
  let vc = ver.preview;
  let dc = del.kind === "ok" ? del.preview : undefined;
  const current = () =>
    dc === undefined ? undefined : { ver: vc, del: dc, ackLine: ackLineOf(ctx.full, vc.ack) };
  return {
    preview: current(),
    delExit: del.kind === "exit" ? del.result : undefined,
    commitVersion: (): SelectionResult | undefined => {
      const res = ver.commit();
      if (res.kind === "exit") return res.result;
      vc = res;
      return undefined;
    },
    commitDelivery: (): SelectionResult | undefined => {
      if (del.kind === "exit") return del.result;
      const res = del.commit();
      if (res.kind === "exit") return res.result;
      dc = res;
      return undefined;
    },
    outcome: current,
  };
}

type OwnerPreview = ReturnType<
  Exclude<ReturnType<typeof prepareOwnerSection>, { exit: SelectionResult } | undefined>["outcome"]
>;

function ownerSection(
  ctx: Ctx,
  vars: NodeJS.ProcessEnv,
  pdir: string,
  owner: OwnerOpts | undefined,
  tracked: boolean,
  needsOwner: readonly Line[],
  commands: ReadonlyMap<string, string>,
  preVer: ReturnType<typeof skillVersionNotes> | undefined,
  beforeCommit: (preview: OwnerPreview) => void,
) {
  const prepared = prepareOwnerSection(
    ctx,
    vars,
    pdir,
    owner,
    tracked,
    needsOwner,
    commands,
    preVer,
  );
  if (prepared === undefined) {
    beforeCommit(undefined);
    return undefined;
  }
  if ("exit" in prepared) return { exit: prepared.exit };
  beforeCommit(prepared.preview);
  const verStop = prepared.commitVersion();
  if (verStop !== undefined) return { exit: verStop };
  const delStop = prepared.commitDelivery();
  if (delStop !== undefined) return { exit: delStop };
  return prepared.outcome();
}

const boardTail = (
  ctx: Ctx,
  advisory: string | undefined,
  reviewNotes: readonly string[] = [],
): string[] => {
  const recNotes = ctx.rec?.notes ?? [];
  const hasForgeNote = recNotes[0] === FORGE_NOTE;
  const forgeNotes = hasForgeNote ? recNotes.slice(0, 1) : [];
  const afterNudge = hasForgeNote ? recNotes.slice(1) : recNotes;
  return [
    ...forgeNotes.map((n) => "note: " + n),
    ...(ctx.nudge?.note === undefined ? [] : ["note: " + ctx.nudge.note]),
    ...afterNudge.map((n) => "note: " + n),
    ...(advisory === undefined ? [] : ["note: " + advisory]),
    ...reviewNotes.map((n) => "note: " + n),
    ...(ctx.nudge?.lines ?? []),
  ];
};

const ageLinesOf = (ctx: Ctx, views: readonly BoardStatus[]): string[] => {
  const cell = cellOf(ctx.full);
  const lags = (v: BoardStatus) => ctx.rec?.lagIdsByPlan.get(v.plan.slug)?.size ?? 0;
  return views
    .filter((v) => ctx.full || v.stale || lags(v) > 0)
    .map(
      (v) =>
        `${v.stale ? "stale" : "plan"}: ${cell(v.plan.slug)} | updated ${ageText(v.age)}h ago | ${lags(v)} lagging | owner: ${cell(v.plan.owner)}`,
    );
};

function buildProjection(
  ctx: Ctx,
  all: readonly Plan[],
  views: readonly BoardStatus[],
  rows: readonly Line[],
  asked: ReadonlyMap<Row, Asked>,
  closing: string[],
  counts: Counts,
  nOwner: number,
  health: Health & {
    proposal?: Proposal | null | undefined;
    flowActions?: readonly string[] | undefined;
    alertAction?: string | undefined;
    stalledConversations?: readonly BoardAlert[] | undefined;
    extraNotes?: readonly string[] | undefined;
  },
): BoardProjection {
  return {
    views,
    skipped: all.filter((plan) => !plan.span).length,
    needsOwner: nOwner,
    donePrefix: ctx.donePrefix,
    asked,
    close: closing,
    decision: decision(ctx, views, rows, {
      ...counts,
      advice: health.action,
      proposal: health.proposal,
      alertAction: health.alertAction,
    }),
    advisory: undefined,
    backlog: health.lines,
    stalledConversations: health.stalledConversations,
    lagIdsByPlan: ctx.rec?.lagIdsByPlan,
    incompletePlans: ctx.rec?.incompletePlans,
    nudgeByPlan: ctx.nudge?.byPlan,
    extraNotes: health.extraNotes,
  };
}

function emitPageOrPublish(
  ctx: Ctx,
  projection: BoardProjection,
  publish: PublishFn | undefined,
  beforeWrite?: () => SelectionResult | undefined,
  afterWrite?: () => SelectionResult | undefined,
): PublishOutcome {
  let notes: readonly string[] = [];
  if (publish !== undefined) {
    const published = publish(projection, beforeWrite, afterWrite);
    if (published !== undefined && "kind" in published) return published;
    notes = published?.notes ?? [];
  }
  if (ctx.page === undefined) return notes.length === 0 ? undefined : { notes };
  if (publish === undefined) {
    const stop = beforeWrite?.();
    if (stop !== undefined) return stop;
  }
  const page = ctx.page(projection);
  if (publish === undefined && page.kind === "handled" && page.exitCode === 0)
    return afterWrite?.() ?? page;
  return page;
}

function prepareTextReport(
  ctx: Ctx,
  views: readonly BoardStatus[],
  rows: readonly Line[],
): string[] {
  if (ctx.page !== undefined) return [];
  const ageLines = ageLinesOf(ctx, views);
  for (const { row } of rows) if (row.group !== "needs-owner") itemDecisions(row);
  return ageLines;
}

function recoverBoardCommand(parsed: Parsed): string {
  const parts = ["orch.py", "board", "--full"];
  if (parsed.flags.has("--reconcile")) parts.push("--reconcile");
  for (const flag of ["--mine", "--plans-dir", "--assets", "--now", "--forge-repo"]) {
    const val = parsed.flags.get(flag);
    if (typeof val === "string") parts.push(flag, val);
  }
  return parts.map(shellQuote).join(" ");
}

type OwnerOutcome = NonNullable<ReturnType<typeof ownerSection>>;

function readAlertAction(
  ctx: Ctx,
  pdir: string,
  views: readonly BoardStatus[],
  alertHook: AlertHook | undefined,
): { alerts: BoardAlert[]; note: string | undefined; action: string | undefined } {
  const read = alertHook?.read(
    pdir,
    views.map((view) => view.plan),
    ctx.folded,
  ) ?? { alerts: [], note: undefined };
  if (read.alerts.length === 0) return { ...read, action: undefined };
  // Conversation recovery steps (`_conversation_steps`) are unported: defer before any write.
  if (ctx.full && ctx.page === undefined) deferNow("conversation recovery needs Python");
  return { ...read, action: `show the recovery steps with ${recoverBoardCommand(ctx.parsed)}` };
}

function formatReportLines(
  ctx: Ctx,
  views: readonly BoardStatus[],
  rows: readonly Line[],
  asked: ReadonlyMap<Row, Asked>,
  ov: Exclude<OwnerOutcome, { exit: SelectionResult }> | undefined,
): string[] {
  const cell = cellOf(ctx.full);
  const rank = (l: Line) =>
    ov?.del.dueRows.has(l.row) === true ? 0 : l.row.group === "needs-owner" ? 1 : 2;
  const ordered = [...rows].sort((a, b) => rank(a) - rank(b));
  return [
    ...ordered.map((l) =>
      itemLine(
        ctx.full,
        l,
        asked.get(l.row),
        ov?.del.reportedRows.has(l.row) ?? false,
        ctx.rec?.lagIdsByPlan.get(l.view.plan.slug)?.has(l.row.id) ?? false,
      ),
    ),
    ...views.filter(lacksTable).map((v) => `${cell(v.plan.slug)}: no Items table in Current state`),
  ];
}

function buildReportCounts(
  nOwner: number,
  commandsSize: number,
  owner: OwnerOpts | undefined,
  health: Health & {
    proposal?: Proposal | null | undefined;
    flowActions?: readonly string[] | undefined;
  },
  alertAction: string | undefined,
  ov: Exclude<OwnerOutcome, { exit: SelectionResult }> | undefined,
): Counts {
  return {
    due: ov?.del.due ?? nOwner,
    unchanged: ov?.del.unchanged ?? 0,
    reuse: commandsSize > 0,
    acknowledged: owner?.ackVersion !== undefined,
    acked: ov?.ver.ack !== undefined,
    advice: health.action,
    proposal: health.proposal,
    alertAction,
    flowActions: health.flowActions,
  };
}

function deliveryError(result: SelectionResult, error: string | undefined): SelectionResult {
  if (error === undefined || result.kind !== "handled" || result.exitCode !== 0) return result;
  return {
    kind: "handled",
    exitCode: 1,
    stdout: result.stdout,
    stderr: `error: could not record owner question delivery: ${error}\n`,
  };
}

function renderReportOutput(
  ctx: Ctx,
  views: readonly BoardStatus[],
  rows: readonly Line[],
  asked: ReadonlyMap<Row, Asked>,
  commands: ReadonlyMap<string, string>,
  days: ReadonlyMap<string, number>,
  closing: readonly string[],
  ageLines: readonly string[],
  nOwner: number,
  advisory: string | undefined,
  health: Health & { proposal?: Proposal | null | undefined },
  alertLines: readonly string[],
  alertNote: string | undefined,
  reviewNotes: readonly string[],
  counts: Counts,
  ov: Exclude<OwnerOutcome, { exit: SelectionResult }> | undefined,
): SelectionResult {
  const cell = cellOf(ctx.full);
  const apply = (command: string) =>
    !ctx.full && width("apply: " + command) > PLAN_LINE_MAX
      ? "apply: rerun with --full for the decide command"
      : "apply: " + command;
  const earlier = [...days].map(
    ([day, count]) => `note: earlier decision ${day} may apply (${count} item(s))`,
  );
  const alertNotes = alertNote === undefined ? [] : [alertNote];
  const out = handled(0, [
    `board: ${views.length} plan(s), ${rows.length} item(s), ${nOwner} need the owner`,
    ...capped(ctx, ov?.ver.notes ?? []).map((note) => "note: " + note),
    ...(ov?.ackLine ?? []),
    ...capped(ctx, [...closing]).map((name) => `close due: ${cell(name)}`),
    ...capped(ctx, [...commands.values()]).map(apply),
    ...capped(ctx, earlier),
    ...alertLines,
    ...capped(ctx, formatReportLines(ctx, views, rows, asked, ov)),
    ...capped(ctx, [...ageLines]),
    ...health.lines,
    ...boardTail(ctx, advisory, [...alertNotes, ...reviewNotes]),
    decision(ctx, views, rows, counts),
  ]);
  return deliveryError(out, ov?.del.error);
}

function reportExtraNotes(
  ctx: Ctx,
  advisory: string | undefined,
  alertNote: string | undefined,
): string[] {
  const notes = [...(ctx.rec?.notes ?? [])];
  if (ctx.nudge?.note !== undefined)
    notes.splice(notes.at(0) === FORGE_NOTE ? 1 : 0, 0, ctx.nudge.note);
  if (advisory !== undefined) notes.push(advisory);
  if (alertNote !== undefined) notes.push(alertNote);
  return notes;
}

function report(
  ctx: Ctx,
  pdir: string,
  vars: NodeJS.ProcessEnv,
  all: readonly Plan[],
  views: readonly BoardStatus[],
  advisory: string | undefined,
  owner: OwnerOpts | undefined,
  health: ReportSection,
  publish: PublishFn | undefined,
  preVer: ReturnType<typeof skillVersionNotes> | undefined,
  alertRead: ReturnType<typeof readAlertAction>,
  alertHook?: AlertHook,
  /** Saves a reconciliation: after everything that can defer, before any other effect. */
  settle?: () => void,
): SelectionResult {
  const rows = views.flatMap((view) =>
    view.rows.map((row): Line => ({ view, row, held: view.plan.held.has(row.id) })),
  );
  const needsOwner = rows.filter(({ row }) => row.group === "needs-owner");
  const pending = needsOwner.filter((line) => !line.held);
  const { asked, commands, days } = answersOf(
    ctx.parsed,
    all,
    views,
    pending.map(({ view, row }) => ({ view, row })),
  );
  const nOwner = pending.length - commands.size;
  const closing = views.filter((view) => closeDue(ctx, view)).map((view) => view.plan.slug);
  // Compute deferrable report text before emitting or publishing so no write precedes a deferral.
  const ageLines = prepareTextReport(ctx, views, rows);
  const runOwnerEarly = ctx.structured && owner?.ackVersion !== undefined;
  const preparedOwner = runOwnerEarly
    ? prepareOwnerSection(ctx, vars, pdir, owner, views.length > 0, needsOwner, commands, preVer)
    : undefined;
  if (preparedOwner !== undefined && "exit" in preparedOwner) return preparedOwner.exit;
  let ov: OwnerOutcome | undefined = preparedOwner?.preview;
  const countsForProjection = buildReportCounts(
    nOwner,
    commands.size,
    owner,
    health,
    alertRead.action,
    ov,
  );
  const project = () =>
    buildProjection(ctx, all, views, rows, asked, closing, countsForProjection, nOwner, {
      ...health,
      alertAction: alertRead.action,
      stalledConversations: alertRead.alerts,
      extraNotes: reportExtraNotes(ctx, advisory, alertRead.note),
    });
  if (ctx.structured && settle !== undefined) {
    // Building the page first raises every defer while nothing is written.
    if (publish !== undefined) publish(project(), () => handled(0, []));
    else ctx.page?.(project());
    settle();
  }
  const beforeWrite =
    preparedOwner === undefined
      ? undefined
      : () => {
          const stop = preparedOwner.commitVersion();
          if (stop !== undefined) return stop;
          ov = preparedOwner.outcome();
          return preparedOwner.delExit;
        };
  const afterWrite =
    preparedOwner === undefined
      ? undefined
      : () => {
          const stop = preparedOwner.commitDelivery();
          if (stop !== undefined) return stop;
          ov = preparedOwner.outcome();
          return undefined;
        };
  const exported = emitPageOrPublish(ctx, project(), publish, beforeWrite, afterWrite);
  if (exported !== undefined && "kind" in exported) return deliveryError(exported, ov?.del.error);
  const notes = ctx.contextNotes();
  const render = (outcome: OwnerPreview): SelectionResult =>
    renderReportOutput(
      ctx,
      views,
      rows,
      asked,
      commands,
      days,
      closing,
      ageLines,
      nOwner,
      advisory,
      { ...health, lines: [...health.lines, ...notes] },
      alertHook?.format(alertRead.alerts, ctx.now, ctx.full) ?? [],
      alertRead.note,
      exported?.notes ?? [],
      buildReportCounts(nOwner, commands.size, owner, health, alertRead.action, outcome),
      outcome,
    );
  if (!ctx.structured) {
    ov = ownerSection(
      ctx,
      vars,
      pdir,
      owner,
      views.length > 0,
      needsOwner,
      commands,
      preVer,
      (preview) => {
        if (settle === undefined) return;
        render(preview);
        settle();
      },
    );
    if (ov !== undefined && "exit" in ov) return ov.exit;
  }
  return render(ov);
}
