import { existsSync, realpathSync } from "node:fs";

import { scanPlan } from "../commands/plans/plan-file.ts";
import { holdOf, pauseScope, readRecords } from "../commands/plans/records.ts";
import { itemsLayout, unescape } from "../commands/plans/table.ts";
import {
  forgeRefNumber,
  isBareRefNumber,
  labels,
  pauseRepoOf,
  pauseView,
  refKey,
} from "../plan-catalog/pauses.ts";

export { pauseView };

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Evaluates `orch_pause._matching_scope` when the plan has no thread snapshot; `null` on no
 * match, `undefined` when the plan cannot be evaluated cleanly here. */
export function exactHold(
  path: string,
  text: string,
  ref: string,
  own: boolean,
): string | null | undefined {
  if (ref.includes("://") && (ref.includes("?") || ref.includes("#") || ref.includes("@")))
    return undefined;
  if (existsSync(`${path.slice(0, -".md".length)}.threads.json`)) return undefined;
  try {
    const plan = scanPlan(realpathSync.native(path));
    if (utf8.decode(plan.base.bytes) !== text) return undefined;
    const { records } = readRecords(plan);
    const layout = itemsLayout(plan);
    if (layout !== undefined && !layout.columns.has("id")) return undefined;
    const key = pauseScope(plan, layout, records, ref);
    if (key === undefined) return null;
    if (key === "plan" && !own) {
      const repo = pauseRepoOf(plan.plain, plan.span);
      const query = refKey(ref, repo);
      const refCol = layout?.columns.get("ref") ?? -1;
      const bare = isBareRefNumber(query);
      const matchesRow = (layout?.rows ?? []).some((row) => {
        for (const found of labels(row.id, unescape(row.cells[refCol] ?? ""), repo)) {
          if (found === query || (bare && forgeRefNumber(found) === query)) return true;
        }
        return false;
      });
      if (!matchesRow) return null;
    }
    return holdOf(path, key);
  } catch {
    return undefined;
  }
}
