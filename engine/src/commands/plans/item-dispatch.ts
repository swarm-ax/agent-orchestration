import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { dump, receipts, transition, type Book } from "./completion-receipts.ts";
import {
  graphRows,
  project,
  resolve,
  shellQuote,
  STEP,
  type Context,
  type Target,
} from "./dispatch-context.ts";
import { outcome } from "./dispatch-gate.ts";
import { destination, workspace } from "./dispatch-workspace.ts";
import * as m from "./item-meta.ts";
import { editPlan, locateNamed, type Edit, type Plan, type PlansEnv } from "./plan-file.ts";
import { holdOf, itemHolds, pendingRequests } from "./records.ts";
import { isClosed, itemsLayout, stateKind, Unsupported } from "./table.ts";
export { completeEvent } from "./item-complete.ts";

const SPEC: Spec = {
  command: "item",
  valued: { "--dispatch": null, "--now": null },
  switches: ["--abandon-dispatch"],
  required: [],
};
const refuse = (why: string): Edit => ({ result: handled(1, ["action: " + why]) });

function reserve(t: Target, key: string): Edit {
  const { plan, layout, host, book, row, step, item, env } = t;
  const rows = graphRows(layout);
  project(rows, host.folded);
  const ready = rows.find((r) => r.id === item)?.readiness;
  if (ready !== "active" && ready !== "ready")
    return outcome(t, [], "resolve the item's recorded blockers before dispatch", "dispatch-guard");
  const repo = destination(t);
  const lines = ["request: " + key, ...workspace(env, repo)];
  const command = [
    "orch.py",
    "item",
    plan.path,
    item,
    "--dispatch",
    step,
    "--thread=<child-id>",
    "--thread-harness=<harness>",
    "--worker-run=<run-id>",
    "--expected=<P:M@E,tier>",
    "--observed=<file>",
  ]
    .map(shellQuote)
    .join(" ");
  const action =
    "dispatch with the printed request ID; fill the selection and returned values (omit unavailable run or observation), then run " +
    command;
  const next: Record<string, unknown> = { ...book };
  next[key] =
    repo === undefined ? { item, step, state: row.state } : { item, step, state: row.state, repo };
  return outcome(t, lines, action, undefined, dump(next));
}

function abandonDispatch(t: Target, key: string): Edit {
  const { book, item, step } = t;
  const saved = book[key];
  if (!saved)
    return outcome(
      t,
      [],
      `abandon an existing request: no dispatch ${step} is prepared for ${item}`,
      "dispatch-guard",
    );
  if (saved.thread !== undefined)
    return outcome(t, [], "keep this dispatch: its child is already recorded", "dispatch-guard");
  const action = "none; dispatch retired (" + (saved.retired ?? "no child found") + ")";
  if (saved.retired !== undefined) return outcome(t, [], action, undefined, undefined, "override");
  const next: Book = {
    ...book,
    [key]: {
      item: saved.item,
      thread: saved.thread,
      step: saved.step,
      state: saved.state,
      repo: saved.repo,
      run: saved.run,
      target: saved.target,
      applied: saved.applied,
      retired: "no child found",
    },
  };
  return outcome({ ...t, book: next }, [], action, undefined, dump(next), "override");
}

function prepare(t: Target, abandon: boolean): Edit {
  const { plan, layout, book, item, step, row, host, env } = t;
  const key = transition("launch", plan.path, item, step);
  if (abandon) return abandonDispatch(t, key);
  const saved = book[key];
  if (saved?.thread !== undefined) return outcome(t, [], "none; dispatch already recorded");
  const paused = itemHolds(plan, layout);
  const scope = paused.has("plan") ? "plan" : "item " + item;
  if (paused.has(scope)) return { result: handled(0, ["action: " + holdOf(plan.path, scope)]) };
  const closed = stateKind(row.state, host.folded) === "done";
  if (saved && (saved.retired !== undefined || closed))
    return {
      result: handled(0, [
        "action: none; dispatch retired (" + (saved.retired ?? "item closed") + ")",
      ]),
    };
  const pending = saved
    ? key
    : closed
      ? undefined
      : pendingRequests(book).find((r) => r.item === item)?.key;
  if (pending === undefined) return reserve(t, key);
  return outcome(
    t,
    ["request: " + pending, ...workspace(env, book[pending]?.repo)],
    "reconcile the printed dispatch request with the harness before sending again",
    "dispatch-reconcile",
  );
}

function decide(ctx: Context, plan: Plan, abandon: boolean): Edit {
  if (isClosed(plan)) return refuse("use an open plan to dispatch an item");
  const layout = itemsLayout(plan);
  if (layout === undefined || !layout.columns.has("id") || layout.rows.some((r) => !r.wide))
    return deferNow("unsupported Items table");
  const hit = m.findMatch(layout, ctx.item, undefined);
  if (hit === "ambiguous") return refuse("use a unique item ID");
  if (hit === "missing")
    return { result: handled(1, [m.missingItem(ctx.item, plan.path, ctx.env.home)]) };
  if (hit.row.id !== ctx.item) return refuse("dispatch using an existing explicit item ID");
  return prepare({ ...ctx, plan, layout, row: hit.row, book: receipts(plan.path) }, abandon);
}

export function reserveDispatch(
  input: PlansEnv,
  name: string,
  item: string,
  rest: readonly string[],
): CommandResult {
  try {
    const env = { ...input, assetsPath: resolve(input.cwd, input.assetsPath) };
    const flags = parseFlagsWith(m.argumentRules(env), SPEC, rest);
    const step = flags.get("--dispatch");
    if (typeof step !== "string" || !STEP.test(step) || !m.ITEM_ID.test(item))
      return deferNow("flag needs argparse");
    const abandon = flags.has("--abandon-dispatch");
    const now = m.parseNow(flags.get("--now"), env).local;
    const path = locateNamed(env, name) ?? deferNow("item mode");
    return editPlan(env, path, (plan) =>
      decide({ env, item, step, now, host: m.itemHost(env) }, plan, abandon),
    );
  } catch (error) {
    if (error instanceof Unsupported) return deferNow("unsupported Items table");
    if (typeof (error as NodeJS.ErrnoException).code === "string")
      return deferNow("dispatch files unreadable");
    throw error;
  }
}
