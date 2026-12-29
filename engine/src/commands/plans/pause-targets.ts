import type { YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { truthy } from "../../reviewer-selection/catalog.ts";
import { shown } from "../../supervision/text.ts";
import { deferNow } from "../shared/result.ts";
import { findMatch, findPlanOwner, missingItem } from "./item-meta.ts";
import {
  holdOf,
  matchingPauseScope,
  pauseScope,
  readPauseSnapshot,
  threadsOf,
  type Records,
  type SnapshotThread,
} from "./records.ts";
import { itemsLayout, unescape, type Layout } from "./table.ts";

export { pauseHost, type PauseInput } from "./pause-host.ts";

type Plan = Parameters<typeof findPlanOwner>[0];

const HARNESS_TAG = pythonRegex(String.raw`^[a-z0-9][a-z0-9._-]*\Z`);

const CLOSED_STATES = new Set([
  "closed",
  "complete",
  "completed",
  "done",
  "landed",
  "merged",
  "cancelled",
  "canceled",
  "aborted",
]);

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

function rowThreadTags(raw: string, threads: readonly string[]): Map<string, string> {
  const tags = new Map<string, string>();
  if (raw === "") return tags;
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return deferNow("invalid Thread harnesses cell");
  }
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return tags;
  const held = new Map<string, unknown>(Object.entries(stored));
  for (const id of threads) {
    const tag = held.get(id);
    if (typeof tag === "string" && HARNESS_TAG.test(tag)) tags.set(id, tag);
  }
  return tags;
}

function collectChildren(
  plan: Plan,
  layout: Layout | undefined,
  only: Records,
  snapshot: ReadonlyMap<string, SnapshotThread>,
): Map<string, string | undefined> {
  const children = new Map<string, string | undefined>();
  const rowThreads = threadsOf(layout);
  const used = new Set(layout?.columns.values());
  const harnessCol =
    layout?.head.findIndex(
      (cell, at) => !used.has(at) && cell.toLowerCase() === "thread harnesses",
    ) ?? -1;
  for (const row of layout?.rows ?? []) {
    if (pauseScope(plan, layout, only, row.id) === undefined) continue;
    const assigned = rowThreads(row);
    const tags =
      harnessCol < 0
        ? new Map<string, string>()
        : rowThreadTags(unescape(row.cells[harnessCol] ?? ""), assigned);
    for (const thread of assigned) children.set(thread, tags.get(thread));
  }
  for (const [thread, detail] of snapshot) {
    if (pauseScope(plan, layout, only, detail.ref, thread) !== undefined && !children.has(thread)) {
      children.set(thread, detail.harness);
    }
  }
  return children;
}

function childTargets(
  plan: Plan,
  layout: Layout | undefined,
  only: Records,
  snapshot: ReadonlyMap<string, SnapshotThread>,
): string[] {
  let maxLen = 200;
  for (const id of snapshot.keys()) {
    if (id.length > maxLen) maxLen = id.length;
  }
  const owner = findPlanOwner(plan, maxLen);
  const children = collectChildren(plan, layout, only, snapshot);
  const targets: string[] = [];
  for (const [thread, harness] of children) {
    const detail = snapshot.get(thread);
    if (thread === owner || CLOSED_STATES.has(detail?.state ?? "")) continue;
    const tag = harness ?? detail?.harness ?? "harness unknown";
    const status = detail?.state ?? "verify status";
    targets.push(`child: ${shown(thread, 100)} (${tag}; ${status})`);
  }
  return targets;
}

function followupTargets(
  plan: Plan,
  layout: Layout | undefined,
  only: Records,
  snapshot: ReadonlyMap<string, SnapshotThread>,
  due: readonly YamlMap[],
): string[] {
  const targets: string[] = [];
  for (const entry of due) {
    const text = followupField(entry, "ref");
    const id = followupField(entry, "thread");
    if (matchingPauseScope(plan, layout, only, text, id, snapshot) === undefined) continue;
    const kind = entry.has("kind") ? followupField(entry, "kind") : "review";
    targets.push(
      `followup due: [${kind}] ${shown(text, 100)}` +
        (id === "" ? "" : ` (thread ${shown(id, 100)})`),
    );
  }
  return targets;
}

export function formatScopeList(scopes: readonly string[]): string {
  return shown(scopes.join(", "), 100);
}

export function pauseOutput(plan: Plan, key: string, due: readonly YamlMap[]): string[] {
  const layout = pauseLayout(plan);
  const only: Records = new Map([[key, ""]]);
  const snapshot = readPauseSnapshot(plan.path);
  const targets = [
    ...childTargets(plan, layout, only, snapshot),
    ...(due.length === 0 ? [] : followupTargets(plan, layout, only, snapshot, due)),
  ];
  if (targets.length === 0) return [`action: ${holdOf(plan.path, key)}`];
  if (targets.length <= 10) return [...targets, `action: ${CANCEL}`];
  return [
    ...targets.slice(0, 10),
    `… ${targets.length - 10} more (rerun with --full)`,
    `action: rerun with --full, then ${CANCEL}`,
  ];
}
