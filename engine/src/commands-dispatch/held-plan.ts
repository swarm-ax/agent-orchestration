// Python's `work_hold(ref=...)` when a plan does hold the ref, for the refs and plans modelled here.
import { viewPlan } from "../commands/plans/plan-file.ts";
import { holdOf, pauseScope, readRecords } from "../commands/plans/records.ts";
import { itemsLayout, unescape } from "../commands/plans/table.ts";
import { pythonRegex } from "../parity/regex.ts";
import { labels, pauseRepoOf, pauseView, refKey, sameRef } from "../plan-catalog/pauses.ts";
import { realpathSync } from "../regular-file.ts";
import {
  clearOfRef,
  FIELD_CONTROL,
  isScopeRef,
  MARKER_LINE,
  planTexts,
  PRINTABLE,
} from "./pause-check.ts";

const PAUSED_SLUG = pythonRegex(String.raw`^[\x20-\x7e]+\Z`);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The record `_matching_scope` finds without a child thread; `undefined` when it finds none or
 * when a reader of this port could differ. */
function heldKey(path: string, ref: string, slug: string): string | undefined {
  const view = viewPlan(realpathSync.native(path));
  const plan = { ...view, path };
  const { records } = readRecords(plan);
  if (
    FIELD_CONTROL.test(utf8.decode(view.base.bytes)) ||
    ![...records.keys()].every((key) => PRINTABLE.test(key))
  )
    return undefined;
  const layout = itemsLayout(plan);
  const column = layout?.columns.get("ref") ?? -1;
  const rows = layout?.rows ?? [];
  const cellOf = (row: (typeof rows)[number]): string => unescape(row.cells[column] ?? "");
  if (
    layout &&
    (!layout.columns.has("id") ||
      !layout.head.every((cell) => PRINTABLE.test(cell)) ||
      !rows.every((row) => PRINTABLE.test(row.id) && PRINTABLE.test(cellOf(row))))
  )
    return undefined;
  if (!records.has("plan")) return pauseScope(plan, layout, records, ref);
  // A whole-plan pause holds a ref only by the plan's name or by one of its rows.
  if (ref === slug) return "plan";
  const repo = pauseRepoOf(plan.plain, plan.span);
  const query = refKey(ref, repo);
  const listed = rows.some((row) =>
    Array.from(labels(row.id, cellOf(row), repo)).some((label) => sameRef(query, label)),
  );
  return listed ? "plan" : undefined;
}

/** The `hold ...` line, when every plan Python reads before it is modelled. */
export function heldPause(folder: string, ref: string): string | undefined {
  if (!isScopeRef(ref)) return undefined;
  const paused = [];
  for (const { name, path, text } of planTexts(folder)) {
    if (!MARKER_LINE.test(text)) continue;
    const { keys } = pauseView(text);
    if (keys.length === 0) continue;
    const slug = name.slice(0, -".md".length);
    if (!PAUSED_SLUG.test(slug)) return undefined;
    paused.push({ path, text, keys, slug });
  }
  // `_board_paths` sorts by slug, and the first plan that holds answers.
  for (const { path, text, keys, slug } of paused.sort((a, b) => (a.slug < b.slug ? -1 : 1))) {
    const key = heldKey(path, ref, slug);
    if (key !== undefined) return holdOf(path, key);
    if (!clearOfRef(path, text, keys, ref, ref === slug)) return undefined;
  }
  return undefined;
}
