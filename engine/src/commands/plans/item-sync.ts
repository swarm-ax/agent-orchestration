// `orch.py item sync <plan> [--apply] [--receipt]`: forge reconciliation for plan items.
import { spawnUtf8Exec } from "../../core/git-text.ts";
import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { receipts, retireDispatches } from "./completion-receipts.ts";
import { forgeStates, instantOf, type ForgeState } from "./forge-cache.ts";
import { quoted } from "./hold.ts";
import * as m from "./item-meta.ts";
import * as r from "./item-sync-refs.ts";
import * as p from "./plan-file.ts";
import * as t from "./table.ts";

const SPEC: Spec = {
  command: "item",
  valued: { "--now": null, "--owner-thread": null },
  switches: ["--apply", "--receipt", "--full"],
  required: [],
  lastWins: ["--now", "--owner-thread", "--apply", "--receipt", "--full"],
};
const NOTE = "note: forge reconciliation incomplete (unresolved refs or unavailable access)";
const ENV_KEYS = ["T3CODE_THREAD_ID", "CODEX_THREAD_ID", "AGENT_ORCHESTRATION_HARNESS"];
const cap = (xs: readonly string[], full: boolean): string[] =>
  full || xs.length <= 10
    ? [...xs]
    : [...xs.slice(0, 10), `\u2026 ${xs.length - 10} more (rerun with --full)`];

type State = {
  plan: p.Plan;
  layout: t.Layout | undefined;
  lagging: r.SyncRow[];
  incomplete: boolean;
  openDone: r.OpenDone[];
  changed: boolean;
  written: boolean;
  receiptOut?: string;
};
type Ctx = {
  env: p.PlansEnv;
  host: m.SyncHost;
  apply: boolean;
  receipt: boolean;
  full: boolean;
  stamp: string;
  owner?: string | undefined;
};

function harnessOwner(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const h = (env.AGENT_ORCHESTRATION_HARNESS ?? "").trim().toLowerCase();
  const raw =
    h === "codex"
      ? env.CODEX_THREAD_ID
      : h === "t3" || (h === "" && env.T3CODE_THREAD_ID !== undefined)
        ? env.T3CODE_THREAD_ID
        : h === ""
          ? env.CODEX_THREAD_ID
          : undefined;
  const v = raw === undefined ? "" : m.pyStrip(raw);
  return m.isThreadId(v) ? v : undefined;
}

function ownerAction(
  plan: p.Plan,
  c: Ctx,
  written: boolean,
  decision: string,
  allowDefer = false,
): string {
  if (!written) return decision;
  let existing: string | undefined;
  try {
    existing = m.findPlanOwner(plan);
  } catch (err) {
    if (allowDefer) throw err;
  }
  if (existing !== undefined) return decision;
  if (allowDefer && c.owner === undefined && ENV_KEYS.some((k) => c.env.env[k] !== undefined))
    deferNow("harness thread env present");
  const name = plan.path.slice(plan.path.lastIndexOf("/") + 1);
  const who = c.owner ?? harnessOwner(c.env.env) ?? "<owning-thread-id>";
  const act = `add Owner thread: ${who} as the first field under Current state in ${m.shown(name)}`;
  return decision === "none" || decision.startsWith("none;") ? act : `${act}; then ${decision}`;
}

function checkedLayout(plan: p.Plan): t.Layout | undefined {
  const layout = t.itemsLayout(plan);
  if (layout !== undefined && (!layout.columns.has("id") || layout.rows.some((row) => !row.wide)))
    deferNow("unsupported Items table");
  return layout;
}

const renderSync = (plan: p.Plan, layout: t.Layout, ch: ReadonlyMap<t.Row, t.Changes>, c: Ctx) =>
  t.render(plan, layout, ch, c.stamp, undefined, {
    extra: m.extraColumns(layout),
    folded: c.host.folded,
    unblocks: c.host.unblocks,
  });

function preflight(
  plan: p.Plan,
  layout: t.Layout | undefined,
  rows: readonly r.SyncRow[],
  c: Ctx,
  hasRefs: boolean,
): void {
  const done = c.host.prefixes.done?.[0] ?? "done";
  const pending = c.host.prefixes.pending?.[0] ?? "pending";
  m.show(c.env, [done, pending, ...(!c.full && rows.length > 10 ? ["\u2026"] : [])]);
  if ((c.apply && hasRefs) || c.receipt) p.checkLockPath(plan.path);
  if (c.receipt && layout !== undefined) r.preflightTags(layout);
  if (!c.apply || layout === undefined || !hasRefs) return;
  ownerAction(plan, c, true, "none", true);
  receipts(plan.path);
  const ch = new Map(
    rows.filter((x) => x.refs.size > 0).map((x) => [x.row, new Map([["state", done]])]),
  );
  try {
    renderSync(plan, layout, ch, c);
  } catch (err) {
    if (err instanceof t.Unsupported) deferNow("unsupported Items table");
    throw err;
  }
  p.requireSyncDir(plan.path);
}

function applyLocked(cur: p.Plan, layout: t.Layout, s: State, c: Ctx): CommandResult | undefined {
  const done = c.host.prefixes.done?.[0] ?? "done";
  const ch = new Map(s.lagging.map((row) => [row.row, new Map([["state", done]])]));
  const lines = renderSync(cur, layout, ch, c);
  const retired = retireDispatches(cur.path, new Set(s.lagging.map((row) => row.row.id)));
  const write = () => p.saveEdit(cur, { result: handled(0, []), lines });
  const saved = retired.commit === undefined ? write() : retired.commit(write);
  if (saved.status !== "handled" || saved.exitCode !== 0) return saved;
  s.written = true;
  if (c.receipt) {
    s.plan = p.viewPlan(cur.path, c.env.env);
    s.layout = checkedLayout(s.plan);
  }
  return undefined;
}

function reconcileLocked(
  s: State,
  c: Ctx,
  active: ReadonlyMap<string, ReadonlySet<number>>,
  states: ReadonlyMap<string, ForgeState>,
): CommandResult | undefined {
  const observed = new Set(s.lagging.map(r.sig));
  let release: () => void;
  try {
    release = p.holdPlanLock(s.plan.path, c.env.env);
  } catch {
    return handled(1, ["action: use a readable plan file and grant write access for item updates"]);
  }
  try {
    const cur = p.viewPlan(s.plan.path, c.env.env);
    if (t.isClosed(cur)) return handled(0, ["action: none; plan closed"]);
    const same =
      cur.lines.length === s.plan.lines.length && cur.lines.every((l, i) => l === s.plan.lines[i]);
    if (c.receipt && !same)
      return handled(0, ["action: rerun item sync for plan changes during reconciliation"]);
    [s.plan, s.layout] = [cur, checkedLayout(cur)];
    const next = r.analyze(r.collectRefs(cur, s.layout, c.host).rows, states);
    s.lagging = next.lagging.filter((row) => observed.has(r.sig(row)));
    [s.incomplete, s.openDone, s.changed] = [
      next.incomplete,
      next.openDone,
      s.lagging.length < observed.size,
    ];
    if (c.apply && s.lagging.length > 0 && s.layout !== undefined) {
      const err = applyLocked(cur, s.layout, s, c);
      if (err !== undefined) return err;
    }
    if (c.receipt)
      s.receiptOut = r.receiptLine(s.plan.path, s.layout, active, states, s.incomplete, s.openDone);
    return undefined;
  } catch (err) {
    if (err instanceof Error && "code" in err)
      return handled(1, [
        "action: use a readable plan file and grant write access for item updates",
      ]);
    return handled(0, ["action: rerun item sync for plan changes during reconciliation"]);
  } finally {
    release();
  }
}

function formatLines(s: State, c: Ctx, target: string): string[] {
  const [done, pending] = [
    c.host.prefixes.done?.[0] ?? "done",
    c.host.prefixes.pending?.[0] ?? "pending",
  ];
  const out: string[] = s.receiptOut === undefined ? [] : [s.receiptOut];
  const cmd = (id: string, st: string) =>
    `orch.py item ${target} ${quoted(id)} --state ${quoted(st)}`;
  const lagLines = s.lagging.map((row) =>
    c.apply ? `applied: ${row.row.id} -> ${done}` : cmd(row.row.id, done),
  );
  out.push(...cap(lagLines, c.full));
  const counts = r.countsOf(s.layout?.rows ?? []);
  const openLines = s.openDone.map(({ row, refs }) => {
    const ok = m.ITEM_ID.test(row.id) && counts.get(row.id) === 1;
    const reopen = ok ? ` or reopen the row with ${cmd(row.id, pending)}` : "";
    return `advisory: done item ${row.id} has open ${refs.join(", ")}; close the tracker item${reopen}`;
  });
  out.push(...cap(openLines, c.full));
  if (s.incomplete) out.push(NOTE);
  const needOwner = s.lagging.filter((row) => row.needs).length;
  if (needOwner > 0) out.push(`note: ${needOwner} item(s) still need the owner`);
  let action: string;
  if (s.changed)
    action = ownerAction(
      s.plan,
      c,
      s.written,
      "rerun item sync for rows changed during reconciliation",
    );
  else if (s.lagging.length > 0 && !c.apply)
    action = `run the listed item commands or rerun item sync with --apply (${s.lagging.length} lagging)`;
  else {
    let dec = ownerAction(s.plan, c, s.written, "none");
    if (dec === "none" && s.openDone.length > 0)
      dec = `close or reopen ${s.openDone.length} done item(s) with open refs`;
    action =
      dec !== "none" || s.lagging.length === 0
        ? dec
        : `none; updated ${s.lagging.length} lagging item(s)`;
  }
  return [...out, `action: ${action}`];
}

/** `orch.py item sync <plan> [--apply] [--receipt] [--full]`. */
export function runSync(planName: string, rest: readonly string[], env: p.PlansEnv): CommandResult {
  const rules = m.argumentRules(env);
  rules.token(planName);
  const flags = parseFlagsWith(rules, SPEC, rest);
  const [host, now, path] = [
    m.syncHost(env),
    m.parseNow(flags.get("--now"), env),
    p.locateNamed(env, planName),
  ];
  const rawOwner = flags.get("--owner-thread");
  if (flags.has("--owner-thread") && (typeof rawOwner !== "string" || !m.isThreadId(rawOwner)))
    return handled(1, ["action: pass a valid owning conversation ID with --owner-thread"]);
  if (path === undefined)
    return p.plainName(planName)
      ? handled(1, ["action: use a readable plan file and grant write access for item updates"])
      : deferNow("item mode");
  const plan = p.viewPlan(path, env.env);
  if (plan.span === undefined || t.isClosed(plan))
    return handled(1, ["action: use an open plan with a Current state section"]);
  const layout = checkedLayout(plan);
  const { rows, wanted } = r.collectRefs(plan, layout, host);
  const active = new Map<string, Set<number>>();
  for (const row of rows) for (const key of row.refs) r.addWanted(active, key);
  const [apply, receipt, full] = [
    flags.has("--apply"),
    flags.has("--receipt"),
    flags.has("--full"),
  ];
  const owner = typeof rawOwner === "string" ? rawOwner : undefined;
  const c: Ctx = { env, host, apply, receipt, full, stamp: now.stamp, owner };
  const target = r.itemTarget(plan, env);
  preflight(plan, layout, rows, c, wanted.size > 0);
  const fctx = { cwd: env.cwd, env: env.env, assetsPath: env.assetsPath, exec: spawnUtf8Exec };
  const states = forgeStates(fctx, wanted, host.forge, instantOf(now.micro, now.local));
  const s: State = { plan, layout, ...r.analyze(rows, states), changed: false, written: false };
  if ((apply && s.lagging.length > 0) || receipt) {
    const early = reconcileLocked(s, c, active, states);
    if (early !== undefined) return early;
  }
  return m.show(env, formatLines(s, c, target));
}
