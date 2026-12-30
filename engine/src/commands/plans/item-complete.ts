import { parseArgsWith, type ArgsSpec } from "../shared/argv.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";
import {
  dump,
  save,
  receipts,
  transition,
  type Book,
  type Receipt,
} from "./completion-receipts.ts";
import * as m from "./item-meta.ts";
import { advance } from "./item-ready.ts";
import { itemTarget } from "./item-threads.ts";
import {
  editPlan,
  locateItem,
  unreadableItem,
  scanPlanText,
  type Edit,
  type Plan,
  type PlansEnv,
} from "./plan-file.ts";
import { pendingRequests } from "./records.ts";
import {
  isClosed,
  itemsLayout,
  render,
  stateKind,
  Unsupported,
  type Layout,
  type Row,
} from "./table.ts";

const SPEC: ArgsSpec = {
  command: "item",
  valued: { "--complete-event": null, "--thread": null, "--state": null, "--now": null },
  switches: [],
  required: [],
  repeat: ["--thread"],
  lastWins: ["--complete-event", "--state", "--now"],
};
type Event = { item: string; thread: string; step: string; target: string; key: string };
type Context = { env: PlansEnv; host: m.Host; stamp: string; event: Event };

const refuse = (why: string): Edit => ({ result: handled(1, ["action: " + why]) });
function successor(plan: Plan, env: PlansEnv, row: m.Edge, book: Book): string[] {
  const step = transition("successor", row.id, [...row.after].sort());
  if (Object.hasOwn(book, transition("launch", plan.path, row.id, step))) return [];
  return [`reserve: orch.py item ${itemTarget(plan, env)} ${row.id} --dispatch ${step}`];
}

function settle(book: Book, record: Receipt, item: string, closed: boolean): string[] {
  const after: string[] = [];
  if (record.applied !== true) {
    record.applied = true;
    after.push(dump(book));
  }
  if (closed) {
    const retiring = pendingRequests(book).filter((r) => r.item === item);
    for (const r of retiring) {
      const launch = book[r.key];
      if (launch) launch.retired = "item closed";
    }
    if (retiring.length > 0) after.push(dump(book));
  }
  return after;
}

// A retry must leave later edits in place, even if the first writer never marked the receipt applied.
function shouldApply(
  record: Receipt,
  row: Row,
  target: string,
  done: (state: string) => boolean,
): boolean {
  return (
    record.applied !== true &&
    record.state === row.state &&
    row.state !== target &&
    !done(row.state)
  );
}

function update(
  ctx: Context,
  plan: Plan,
  layout: Layout,
  row: Row,
  book: Book,
  report: boolean,
): Edit {
  const { event, host, env, stamp } = ctx;
  const { item, thread, step, target, key } = event;
  const saved = book[key];
  if (saved && saved.target !== target)
    return refuse("reuse the state already recorded for this completion");
  const extra = m.extraColumns(layout);
  if (!saved && !m.afterIds(m.cellOf(row, extra, "threads")).includes(thread))
    return refuse("use a child assigned to this item");
  let record: Receipt;
  if (saved !== undefined) {
    record = saved;
  } else {
    record = {
      item,
      thread,
      step,
      state: row.state,
      repo: undefined,
      run: undefined,
      target,
      applied: undefined,
      retired: undefined,
    };
  }
  book[key] = record;
  const before = saved === undefined ? dump(book) : undefined;
  const done = (state: string) => stateKind(state, host.folded) === "done";
  const changes = shouldApply(record, row, target, done);
  const lines = changes
    ? render(plan, layout, new Map([[row, new Map([["state", target]])]]), stamp, undefined, {
        extra,
        folded: host.folded,
        unblocks: host.unblocks,
      })
    : undefined;
  const current = lines ? { ...plan, ...scanPlanText(lines.join("")) } : plan;
  if (changes && m.findPlanOwner(current) === undefined) deferNow("item mode");
  const after = settle(book, record, item, done(changes ? target : row.state));
  const advice =
    changes && done(target) && host.ledger
      ? m.retroAdvisor(env, host.defaultRepo, stamp)(current)
      : undefined;
  const result = handled(0, [
    "event: " + key,
    ...(advice !== undefined ? ["advisory: " + advice] : []),
    ...(report ? [`report: orch.py report --event ${key} --kind update`] : []),
    ...advance(
      host,
      current,
      itemsLayout(current) ?? deferNow("unsupported Items table"),
      pendingRequests(book),
      report ? (r) => (r.after.includes(item) ? successor(current, env, r, book) : []) : undefined,
    ),
  ]);
  return {
    lines,
    result,
    commit: (write) => save(plan.path + ".dispatch.json", before, after, write),
  };
}

function decide(ctx: Context, plan: Plan): Edit {
  if (isClosed(plan)) return { result: handled(0, ["action: none; plan closed"]) };
  const layout = itemsLayout(plan);
  if (layout === undefined || !layout.columns.has("id") || layout.rows.some((r) => !r.wide))
    return deferNow("unsupported Items table");
  const { item, thread, step } = ctx.event;
  const hit = m.findMatch(layout, item, undefined);
  if (hit === "ambiguous") return refuse("use a unique item ID");
  if (hit === "missing")
    return { result: handled(1, [m.missingItem(item, plan.path, ctx.env.home)]) };
  if (hit.row.id !== item) return refuse("complete using an existing item ID");
  const book = receipts(plan.path);
  const binding = Object.entries(book)
    .reverse()
    .find(
      ([k, v]) =>
        k.startsWith("launch-") && v.item === item && v.thread === thread && v.run !== undefined,
    );
  if (binding && binding[1].run !== step)
    return refuse("use the run ID recorded by item --dispatch");
  return update(ctx, plan, layout, hit.row, book, binding !== undefined);
}

export function completeEvent(
  env: PlansEnv,
  name: string,
  item: string,
  rest: readonly string[],
): CommandResult {
  const { flags, repeated } = parseArgsWith(m.argumentRules(env), SPEC, rest);
  const step = runKey(flags.get("--complete-event"));
  const thread = flags.get("--thread");
  const state = flags.get("--state");
  const host = m.itemHost(env);
  const { stamp } = m.parseNow(flags.get("--now"), env);
  if (
    !m.ITEM_ID.test(item) ||
    typeof thread !== "string" ||
    !m.isThreadId(thread) ||
    typeof state !== "string" ||
    !m.pyPrintable(state)
  )
    return deferNow("flag needs argparse");
  const target = m.pyStrip(state);
  if (
    repeated.get("--thread")?.length !== 1 ||
    step === undefined ||
    stateKind(target, host.folded) === undefined
  )
    return handled(1, [
      "action: use --complete-event RUN with one assigned --thread and a valid --state",
    ]);
  const path = locateItem(env, name);
  if (path === undefined) return unreadableItem();
  const event = { item, thread, step, target, key: transition("complete", item, thread, step) };
  try {
    return editPlan(env, path, (plan) => decide({ env, host, stamp, event }, plan), true);
  } catch (error) {
    if (error instanceof Unsupported) return deferNow("unsupported Items table");
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EACCES" || code === "EPERM")
      return deferNow("plan unreadable for a reason other than absence");
    if (typeof code === "string") return deferNow("completion files unreadable");
    throw error;
  }
}
