import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { dump, receipts, transition } from "./completion-receipts.ts";
import {
  badThreads,
  checkSelectionDispatch,
  graphRows,
  project,
  resolve,
  runKey,
  sameRun,
  shellQuote,
  STEP,
  THREAD_HARNESS,
  type Context,
  type Target,
} from "./dispatch-context.ts";
import { outcome } from "./dispatch-gate.ts";
import { destination, workspace } from "./dispatch-workspace.ts";
import * as m from "./item-meta.ts";
import { editPlan, locateNamed, type Edit, type Plan, type PlansEnv } from "./plan-file.ts";
import { holdOf, pauseScope, pendingRequests, readRecords } from "./records.ts";
import { isClosed, itemsLayout, stateKind, Unsupported } from "./table.ts";
export { completeEvent } from "./item-complete.ts";

const SPEC: Spec = {
  command: "item",
  valued: {
    "--dispatch": null,
    "--now": null,
    "--thread": null,
    "--thread-harness": null,
    "--worker-run": null,
    "--selection": null,
    "--observed": null,
    "--state": null,
  },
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
  saved.retired = "no child found";
  return outcome(t, [], action, undefined, dump(book), "override");
}

function prepareRecorded(t: Target, saved: ReturnType<typeof receipts>[string] | undefined): Edit {
  if (saved === undefined)
    return outcome(
      t,
      [],
      "prepare the dispatch with item --dispatch before recording a child",
      "dispatch-guard",
    );
  if (saved.retired === "no child found")
    return outcome(t, [], "use a non-abandoned dispatch when recording a child", "dispatch-guard");
  if (saved.thread !== undefined) {
    if (t.worker !== saved.thread)
      return outcome(
        t,
        [],
        "use the child ID already recorded for this dispatch",
        "dispatch-guard",
      );
    if (
      t.run !== undefined &&
      t.run !== "" &&
      saved.run !== undefined &&
      !sameRun(saved.run, t.run)
    )
      return outcome(t, [], "use the run ID already recorded for this dispatch", "dispatch-guard");
    if (
      t.run !== undefined &&
      t.run !== "" &&
      saved.harness !== undefined &&
      saved.harness !== t.harness
    )
      return outcome(t, [], "use the harness already recorded for this dispatch", "dispatch-guard");
  }
  return deferNow("recording a prepared dispatch needs Python");
}

function prepare(t: Target, abandon: boolean): Edit {
  const { plan, layout, book, item, step, row, host, env } = t;
  const key = transition("launch", plan.path, item, step);
  if (abandon) return abandonDispatch(t, key);
  const saved = book[key];
  if (t.worker !== undefined) return prepareRecorded(t, saved);
  if (saved?.thread !== undefined) return outcome(t, [], "none; dispatch already recorded");
  const { records } = readRecords(plan);
  const scope = pauseScope(plan, layout, records, item);
  if (scope !== undefined) return { result: handled(0, ["action: " + holdOf(plan.path, scope)]) };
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

const refuseAction = (msg: string): CommandResult => handled(1, ["action: " + msg]);

function validateThreadFlags(flags: ReadonlyMap<string, string | true>): string | undefined {
  const thread = flags.get("--thread");
  const threadHarness = flags.get("--thread-harness");
  if (typeof thread !== "string" && typeof threadHarness !== "string") return undefined;
  return badThreads({
    ids: typeof thread === "string" ? [thread] : undefined,
    harness: typeof threadHarness === "string" ? threadHarness : undefined,
    replace: undefined,
  });
}

function validateWorkerAndState(
  host: m.Host,
  flags: ReadonlyMap<string, string | true>,
): CommandResult | undefined {
  const thread = flags.get("--thread");
  const harness = flags.get("--thread-harness");
  const workerRun = flags.get("--worker-run");
  const state = flags.get("--state");
  const badRun =
    typeof harness !== "string" || typeof workerRun !== "string" || runKey(workerRun) === undefined;
  if (workerRun !== undefined && badRun)
    return refuseAction("pass --worker-run with --dispatch, --thread and --thread-harness");
  const badState =
    state !== undefined &&
    (thread === undefined ||
      typeof state !== "string" ||
      stateKind(m.pyStrip(state), host.folded) !== "in-progress");
  if (badState || (thread !== undefined && (typeof thread !== "string" || thread === "")))
    return refuseAction(
      "use --dispatch STEP with an optional single --thread and in-progress --state",
    );
  return undefined;
}

function validateDispatchFlags(
  host: m.Host,
  flags: ReadonlyMap<string, string | true>,
  abandon: boolean,
): CommandResult | undefined {
  const bad = validateThreadFlags(flags);
  if (bad !== undefined) return refuseAction(bad);
  const thread = flags.get("--thread");
  const selection = flags.get("--selection");
  const state = flags.get("--state");
  if (typeof state === "string" && state !== "" && !m.pyPrintable(state))
    return refuseAction("use single-line item values");
  const wantsSel = selection !== undefined || flags.get("--observed") !== undefined;
  if (wantsSel && (thread === undefined || selection === undefined))
    return refuseAction(
      "use --selection or --expected and any observation with item --dispatch STEP --thread ID",
    );
  if (abandon && (thread !== undefined || state !== undefined))
    return refuseAction(
      "pass --dispatch STEP --abandon-dispatch after confirming no child was created",
    );
  return validateWorkerAndState(host, flags);
}

function parseBinding(
  env: PlansEnv,
  host: m.Host,
  item: string,
  flags: ReadonlyMap<string, string | true>,
  abandon: boolean,
  nowRaw: string | true | undefined,
):
  | { worker: string; run?: string | undefined; harness?: string | undefined }
  | CommandResult
  | undefined {
  const thread = flags.get("--thread");
  const threadHarness = flags.get("--thread-harness");
  const workerRun = flags.get("--worker-run");
  const selection = flags.get("--selection");
  const observed = flags.get("--observed");
  const state = flags.get("--state");
  if (
    thread === undefined &&
    threadHarness === undefined &&
    workerRun === undefined &&
    selection === undefined &&
    observed === undefined &&
    state === undefined
  )
    return undefined;
  const bad = validateDispatchFlags(host, flags, abandon);
  if (bad !== undefined) return bad;
  if (typeof thread !== "string") return deferNow("flag needs argparse");
  if (selection === undefined) {
    return {
      worker: thread,
      run: typeof workerRun === "string" ? workerRun : undefined,
      harness: typeof threadHarness === "string" ? threadHarness : undefined,
    };
  }
  if (typeof threadHarness !== "string" || !THREAD_HARNESS.test(threadHarness))
    return deferNow("selection harness needs Python");
  if (typeof selection !== "string" || typeof observed !== "string")
    return deferNow("selection without --observed needs Python");
  const run = checkSelectionDispatch(
    env,
    item,
    thread,
    threadHarness,
    selection,
    observed,
    typeof nowRaw === "string" ? nowRaw : undefined,
    typeof workerRun === "string" ? workerRun : undefined,
  );
  return typeof run === "string" ? { worker: thread, run, harness: threadHarness } : run;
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
    const nowRaw = flags.get("--now");
    const now = m.parseNow(nowRaw, env).local;
    const host = m.itemHost(env);
    const binding = parseBinding(env, host, item, flags, abandon, nowRaw);
    if (binding !== undefined && "status" in binding) return binding;
    const path = locateNamed(env, name) ?? deferNow("item mode");
    return editPlan(env, path, (plan) =>
      decide({ env, item, step, now, host, ...binding }, plan, abandon),
    );
  } catch (error) {
    if (error instanceof Unsupported) return deferNow("unsupported Items table");
    if (typeof (error as NodeJS.ErrnoException).code === "string")
      return deferNow("dispatch files unreadable");
    throw error;
  }
}
