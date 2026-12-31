import { pyRepr } from "../../core/entry.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { truthy } from "../../reviewer-selection/catalog.ts";
import { shown } from "../../supervision/text.ts";
import { deferNow } from "../shared/result.ts";
import { findMatch, findPlanOwner, isThreadIdWithin, missingItem } from "./item-meta.ts";
import type { Plan } from "./plan-file.ts";
import {
  CLOSED_STATES,
  holdOf,
  matchingPauseScope,
  pauseLayout,
  pauseScope,
  readPauseSnapshot,
  threadsOf,
  type PauseSnapshot,
  type Records,
  type SnapshotThread,
} from "./records.ts";
import { unescape, type Layout } from "./table.ts";
import { storedTags } from "./thread-tags.ts";

export { pauseHost, type PauseInput } from "./pause-host.ts";

export function pauseItem(plan: Plan, selector: string, home: string): string {
  const layout = pauseLayout(plan);
  const match = layout === undefined ? "missing" : findMatch(layout, selector, undefined);
  if (match === "ambiguous") return match;
  if (match === "missing") return missingItem(selector, plan.path, home, match);
  return `item ${match.row.id}`;
}

const CANCEL =
  "cancel the listed active children and due wakeups through their harness or scheduler adapter; confirm they stopped (references/harnesses.md)";

// Python applies len/slicing to ref and thread *before* interpolation. Numeric
// YAML also loses the distinction between 5 and 5.0 in the native reader.
function followupText(value: YamlValue | undefined, field: string, nested = false): string {
  if (typeof value === "string") return nested ? pyRepr(value) : value;
  const repr = nested || field === "kind";
  if (!repr && !truthy(value)) return "";
  if (Array.isArray(value) && (repr || value.length <= 100))
    return "[" + value.map((v) => followupText(v, field, true)).join(", ") + "]";
  if (value instanceof Map && (repr || value.size <= 100)) {
    const pairs: string[] = [];
    value.forEach((v, k) => pairs.push(pyRepr(k) + ": " + followupText(v, field, true)));
    return "{" + pairs.join(", ") + "}";
  }
  if (repr && typeof value === "boolean") return value ? "True" : "False";
  if (repr && value === null) return "None";
  return deferNow(`followup ${field} needs Python`);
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
        : storedTags(unescape(row.cells[harnessCol] ?? ""), assigned);
    for (const thread of assigned) children.set(thread, tags.get(thread));
  }
  snapshot.forEach((detail, thread) => {
    if (pauseScope(plan, layout, only, detail.ref, thread) !== undefined && !children.has(thread)) {
      children.set(thread, detail.harness);
    }
  });
  return children;
}

export function owningThread(
  plan: Pick<Plan, "plain" | "span">,
  snapshot: PauseSnapshot,
  maxLen: number,
): string | undefined {
  const fromPlan = findPlanOwner(plan, maxLen);
  if (fromPlan !== undefined) return fromPlan;
  const open: SnapshotThread[] = [];
  snapshot.threads.forEach((t) => {
    if (!CLOSED_STATES.has(t.state) && isThreadIdWithin(t.id, maxLen)) open.push(t);
  });
  const explicit = snapshot.ownerThread;
  if (explicit !== undefined && explicit !== "")
    return open.some((t) => t.id === explicit) ? explicit : undefined;
  const owners = open.filter((t) => t.role === "orchestrator").map((t) => t.id);
  return owners.length === 1 ? owners[0] : undefined;
}

function childTargets(
  plan: Plan,
  layout: Layout | undefined,
  only: Records,
  snapshot: PauseSnapshot,
): string[] {
  let maxLen = 0;
  snapshot.threads.forEach((_detail, id) => {
    const len = Array.from(id).length;
    if (len > maxLen) maxLen = len;
  });
  if (snapshot.threads.size === 0) maxLen = 200;
  const owner = owningThread(plan, snapshot, maxLen);
  const children = collectChildren(plan, layout, only, snapshot.threads);
  const targets: string[] = [];
  children.forEach((harness, thread) => {
    const detail = snapshot.threads.get(thread);
    if (thread === owner || CLOSED_STATES.has(detail?.state ?? "")) return;
    const tag =
      harness !== undefined && harness !== ""
        ? harness
        : detail?.harness !== undefined && detail.harness !== ""
          ? detail.harness
          : "harness unknown";
    const status = detail?.state ?? "verify status";
    targets.push(`child: ${shown(thread, 100)} (${tag}; ${status})`);
  });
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
    const ref = entry.get("ref");
    const thread = entry.get("thread");
    // Only strings can match plan labels or thread IDs. Display the original values.
    if (
      matchingPauseScope(
        plan,
        layout,
        only,
        typeof ref === "string" ? ref : "",
        typeof thread === "string" ? thread : "",
        () => snapshot,
      ) === undefined
    )
      continue;
    const text = followupText(ref, "ref");
    const id = followupText(thread, "thread");
    const kind = entry.has("kind") ? followupText(entry.get("kind"), "kind") : "review";
    targets.push(
      `followup due: [${kind}] ${typeof ref === "string" ? shown(text, 100) : text}` +
        (id === "" ? "" : ` (thread ${typeof thread === "string" ? shown(id, 100) : id})`),
    );
  }
  return targets;
}

export function formatScopeList(scopes: readonly string[]): string {
  return shown(scopes.join(", "), 100);
}

export function pauseOutput(
  plan: Plan,
  key: string,
  due: readonly YamlMap[],
  full: boolean,
): string[] {
  const layout = pauseLayout(plan);
  const only: Records = new Map([[key, ""]]);
  const snapshot = readPauseSnapshot(plan.path);
  const targets = [
    ...childTargets(plan, layout, only, snapshot),
    ...(due.length === 0 ? [] : followupTargets(plan, layout, only, snapshot.threads, due)),
  ];
  if (targets.length === 0) return [`action: ${holdOf(plan.path, key)}`];
  if (full || targets.length <= 10) return [...targets, `action: ${CANCEL}`];
  return [
    ...targets.slice(0, 10),
    `… ${targets.length - 10} more (rerun with --full)`,
    `action: rerun with --full, then ${CANCEL}`,
  ];
}
