// Plan loading and independent-item action formatting for `defer --plan` (`_selection_plan` and
// `_selection_action` in orch_item_dispatch.py).
import { handoffText } from "../commands/plans/handoff-text.ts";
import { graphRows, heights, project } from "../commands/plans/item-graph.ts";
import { ITEM_ID, PLAN_LINE_MAX, shown } from "../commands/plans/item-meta.ts";
import { locateNamed, viewPlan, type Plan, type PlansEnv } from "../commands/plans/plan-file.ts";
import { readHost } from "../commands/plans/read-host.ts";
import { held, itemHolds, openRequests } from "../commands/plans/records.ts";
import {
  isClosed,
  itemsLayout,
  stateKind,
  Unsupported,
  type Layout,
} from "../commands/plans/table.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

export type SelectedPlan = { path: string; file: Plan; layout: Layout };

function plansEnvOf(env: RoutingEnv): PlansEnv {
  return { ...env, home: env.env.HOME ?? "" };
}

export function loadSelectedPlan(
  name: string,
  ref: string,
  env: RoutingEnv,
): SelectedPlan | RoutingResult {
  if (!ITEM_ID.test(ref))
    return handled(1, [action("pass the current plan item's stable ID with --ref")]);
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
  if (layout === undefined || layout.rows.some((r) => !r.wide))
    deferNow("malformed Items table for defer --plan");
  if (layout.rows.filter((r) => r.id === ref).length !== 1)
    return handled(1, [action("pass the current plan item's stable ID with --ref")]);
  return { path, file, layout };
}

export function selectionActionLines(
  selected: SelectedPlan | undefined,
  ref: string,
  decision: string,
  env: RoutingEnv,
): string[] {
  if (selected === undefined) return [action(decision)];
  const host = readHost(plansEnvOf(env));
  const rows = graphRows(selected.layout);
  project(rows, host.folded);
  const paused = itemHolds(selected.file, selected.layout);
  const closed = new Set(
    rows
      .filter((r) => stateKind(r.state, host.folded) === "done" || held(paused, r.id))
      .map((r) => r.id),
  );
  const reserved = new Set(
    openRequests(selected.path)
      .filter((r) => !closed.has(r.item))
      .map((r) => r.item),
  );
  const height = heights(rows);
  const ready = rows
    .filter(
      (r) => r.readiness === "ready" && !reserved.has(r.id) && !held(paused, r.id) && r.id !== ref,
    )
    .sort((a, b) => (height.get(b.id) ?? 0) - (height.get(a.id) ?? 0));
  const lines = ready
    .slice(0, 10)
    .map((r) => `independent: ${shown(r.id, 60)} ${handoffText(r.title)}`);
  if (ready.length > 10) lines.push(`… ${ready.length - 10} more (rerun with --full)`);
  let act = decision;
  if (ready.length > 0) {
    const suffix = "; evaluate the listed independent items before ending the turn";
    if (`action: ${act}${suffix}`.length <= PLAN_LINE_MAX) act += suffix;
    else lines.push("batch: evaluate the listed independent items before ending the turn");
  }
  lines.push(action(act));
  return lines;
}
