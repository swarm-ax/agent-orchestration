// Plan loading and independent-item action formatting for `defer --plan` (`_selection_plan` and
// `_selection_action` in orch_item_dispatch.py).
import { handoffText } from "../commands/plans/handoff-text.ts";
import { graphRows, heights, project } from "../commands/plans/item-graph.ts";
import {
  findMatch,
  ITEM_ID,
  missingItem,
  PLAN_LINE_MAX,
  shown,
} from "../commands/plans/item-meta.ts";
import { locateNamed, viewPlan, type Plan, type PlansEnv } from "../commands/plans/plan-file.ts";
import { readHost } from "../commands/plans/read-host.ts";
import { openRequests, pauseMatcher, readRecords } from "../commands/plans/records.ts";
import {
  isClosed,
  itemsLayout,
  stateKind,
  Unsupported,
  type Layout,
} from "../commands/plans/table.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

export type SelectedPlan = {
  independentLines: string[];
  hasIndependent: boolean;
};

function plansEnvOf(env: RoutingEnv): PlansEnv {
  return { ...env, home: env.env.HOME ?? "" };
}

function precomputeIndependent(
  path: string,
  file: Plan,
  layout: Layout,
  ref: string,
  penv: PlansEnv,
): SelectedPlan {
  const host = readHost(penv);
  const rows = graphRows(layout);
  project(rows, host.folded);
  const { records: paused } = readRecords(file);
  const matchPause = pauseMatcher(file, layout, paused);
  const isHeld = (id: string): boolean => matchPause(id) !== undefined;
  const closed = new Set(
    rows.filter((r) => stateKind(r.state, host.folded) === "done" || isHeld(r.id)).map((r) => r.id),
  );
  // Parse and validate `<plan>.dispatch.json` here so broken receipts defer before any write.
  const reserved = new Set(
    openRequests(path)
      .filter((r) => !closed.has(r.item))
      .map((r) => r.item),
  );
  const height = heights(rows);
  const ready = rows
    .filter((r) => r.readiness === "ready" && !reserved.has(r.id) && !isHeld(r.id) && r.id !== ref)
    .sort((a, b) => (height.get(b.id) ?? 0) - (height.get(a.id) ?? 0));
  const independentLines = ready
    .slice(0, 10)
    .map((r) => `independent: ${shown(r.id, 60)} ${handoffText(r.title)}`);
  if (ready.length > 10) independentLines.push(`… ${ready.length - 10} more (rerun with --full)`);
  return { independentLines, hasIndependent: ready.length > 0 };
}

export function loadSelectedPlan(
  name: string,
  ref: string,
  env: RoutingEnv,
): SelectedPlan | RoutingResult {
  if (ref === "") return handled(1, [action("pass the current plan item's stable ID with --ref")]);
  const penv = plansEnvOf(env);
  const path = locateNamed(penv, name) ?? deferNow("missing plan for defer --plan");
  let file: Plan;
  try {
    file = viewPlan(path);
  } catch (error) {
    if (error instanceof Unsupported) return deferNow("unsupported plan for defer --plan");
    throw error;
  }
  if (isClosed(file)) return handled(1, [action("select an item in an open plan")]);
  const layout = itemsLayout(file);
  if (layout === undefined || !layout.columns.has("id") || layout.rows.some((r) => !r.wide))
    deferNow("malformed Items table for defer --plan");
  const match = findMatch(layout, ref, undefined);
  if (match === "ambiguous") return handled(1, [action("use a unique item ID")]);
  if (match === "missing") return handled(1, [missingItem(ref, path, penv.home)]);
  if (match.row.id !== ref || !ITEM_ID.test(ref))
    return handled(1, [action("pass the current plan item's stable ID with --ref")]);
  return precomputeIndependent(path, file, layout, ref, penv);
}

export function selectionActionLines(
  selected: SelectedPlan | undefined,
  decision: string,
  queued: boolean,
): string[] {
  if (selected === undefined || !queued) return [action(decision)];
  const lines = [...selected.independentLines];
  let act = decision;
  if (selected.hasIndependent) {
    const suffix = "; evaluate the listed independent items before ending the turn";
    if (`action: ${act}${suffix}`.length <= PLAN_LINE_MAX) act += suffix;
    else lines.push("batch: evaluate the listed independent items before ending the turn");
  }
  lines.push(action(act));
  return lines;
}
