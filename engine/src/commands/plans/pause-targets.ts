import { basename } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import { labels, pauseRepoOf, refKey, sameRef } from "../../plan-catalog/pauses.ts";
import { truthy } from "../../reviewer-selection/catalog.ts";
import { shown } from "../../supervision/text.ts";
import { deferNow } from "../shared/result.ts";
import { findMatch, findPlanOwner, missingItem } from "./item-meta.ts";
import { requireNoChildren, holdOf, threadsOf } from "./records.ts";
import { itemsLayout, unescape, type Layout } from "./table.ts";

export { pauseHost, type PauseInput } from "./pause-host.ts";

type Plan = Parameters<typeof findPlanOwner>[0];

export function pauseItem(plan: Plan, selector: string, home: string): string {
  const layout = pauseLayout(plan);
  // Older compact tables need Python to interpret the item scope.
  if (layout !== undefined && !layout.columns.has("ref")) deferNow("flag needs argparse");
  const match = layout === undefined ? "missing" : findMatch(layout, selector, undefined);
  if (match === "ambiguous") return match;
  if (match === "missing") return missingItem(selector, plan.path, home, match);
  return `item ${match.row.id}`;
}

function pauseLayout(plan: Plan): Layout | undefined {
  const layout = itemsLayout(plan);
  if (layout !== undefined && !layout.columns.has("id"))
    deferNow("a paused plan has legacy item rows");
  return layout;
}

const CANCEL =
  "cancel the listed active children and due wakeups through their harness or scheduler adapter; confirm they stopped (references/harnesses.md)";

function followupField(entry: YamlMap, field: string): string {
  const value = entry.get(field);
  if (typeof value === "string") return value;
  if (field === "kind" || truthy(value)) deferNow(`followup ${field} needs Python`);
  return "";
}

function followupTargets(plan: Plan, key: string, due: readonly YamlMap[]): string[] {
  const layout = pauseLayout(plan);
  const whole = key === "plan";
  const file = basename(plan.path);
  const slug = file.endsWith(".md") ? file.slice(0, -3) : file;
  const rows = layout?.rows.filter((row) => whole || key === `item ${row.id}`) ?? [];
  const repo = pauseRepoOf(plan.plain, plan.span);
  const refCol = layout?.columns.get("ref") ?? -1;
  const rowLabels = rows.flatMap((row) => [
    ...labels(row.id, unescape(row.cells[refCol] ?? ""), repo),
  ]);
  const rowThreads = new Set(rows.flatMap(threadsOf(layout)));
  const targets: string[] = [];
  for (const entry of due) {
    const text = followupField(entry, "ref");
    const id = followupField(entry, "thread");
    const canonical = refKey(text, repo);
    if (
      !(whole && text === slug) &&
      !(canonical !== "" && rowLabels.some((label) => sameRef(canonical, label))) &&
      !(
        id !== "" &&
        (rowThreads.has(id) || (whole && findPlanOwner(plan, Array.from(id).length) === id))
      )
    )
      continue;
    const kind = entry.has("kind") ? followupField(entry, "kind") : "review";
    targets.push(
      `followup due: [${kind}] ${shown(text, 100)}` +
        (id === "" ? "" : ` (thread ${shown(id, 100)})`),
    );
  }
  return targets;
}

export function pauseOutput(plan: Plan, key: string, due: readonly YamlMap[]): string[] {
  requireNoChildren(plan, itemsLayout(plan), () => findPlanOwner(plan));
  const targets = due.length === 0 ? [] : followupTargets(plan, key, due);
  if (targets.length === 0) return [`action: ${holdOf(plan.path, key)}`];
  if (targets.length <= 10) return [...targets, `action: ${CANCEL}`];
  return [
    ...targets.slice(0, 10),
    `… ${targets.length - 10} more (rerun with --full)`,
    `action: rerun with --full, then ${CANCEL}`,
  ];
}
