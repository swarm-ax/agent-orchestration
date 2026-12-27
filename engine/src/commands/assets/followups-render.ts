import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pyPrintable } from "../../host/text.ts";
import { more, shown } from "../../supervision/text.ts";
import { scanPlan } from "../plans/plan-file.ts";
import { holdOf, itemHolds } from "../plans/records.ts";
import { itemsLayout } from "../plans/table.ts";
import { deferralReason, deferNow } from "../shared/result.ts";

export function scalarText(value: YamlValue | undefined): string {
  if (value === undefined || value === null) return "None";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "True" : "False";
  return deferNow("non-scalar followup field");
}
export const field = (entry: YamlMap, key: string, fallback: string): string =>
  entry.has(key) ? scalarText(entry.get(key)) : fallback;

function pauseIO<T>(read: () => T, absent?: T): T {
  try {
    return read();
  } catch (error) {
    if (deferralReason(error) !== undefined) throw error;
    if (absent !== undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return absent;
    return deferNow("unreadable pause state needs Python");
  }
}
export function planHolds(dir: string, entries: YamlMap[]): Map<YamlMap, string> {
  const holds = new Map<YamlMap, string>();
  if (entries.length === 0) return holds;
  const names = pauseIO(() => readdirSync(dir), []);
  const plans = names.filter((name) => name.endsWith(".md") && !name.endsWith(".log.md"));
  const stems = plans.map((name) => name.slice(0, -3)).sort();
  const paused = [];
  for (const stem of stems) {
    const path = join(dir, stem + ".md");
    const plan = pauseIO(() => scanPlan(realpathSync(path)));
    if (plan.span === undefined) continue;
    const layout = itemsLayout(plan);
    const records = itemHolds(plan, layout);
    if (records.size === 0) continue;
    if (layout?.columns.has("id") === false) deferNow("legacy plan items need Python");
    if (names.includes(stem + ".threads.json")) deferNow("pause snapshot needs Python");
    paused.push({ stem, path, layout, records });
  }
  if (paused.length === 0) return holds;
  for (const entry of entries) {
    const raw = entry.get("ref");
    const ref = typeof raw === "string" ? raw.trim() : "";
    if (ref.includes("/") || ref.includes("#")) deferNow("paused forge ref needs Python");
    if (field(entry, "thread", "") !== "" && entry.get("thread") !== null)
      deferNow("paused thread matching needs Python");
    if (ref === "") continue;
    paused.some(({ stem, path, layout, records }) => {
      const rows = layout?.rows.filter(
        (item) => item.id === ref || item.cells[layout.columns.get("ref") ?? -1] === ref,
      );
      const row = rows?.find(({ id }) => records.has(`item ${id}`));
      if (records.has("plan") && ((rows?.length ?? 0) > 0 || raw === stem))
        holds.set(entry, holdOf(path, "plan"));
      else if (row !== undefined) holds.set(entry, holdOf(path, `item ${row.id}`));
      return holds.has(entry);
    });
  }
  return holds;
}

export const cap = (lines: string[], full: boolean): string[] =>
  full || lines.length <= 10 ? lines : [...lines.slice(0, 10), more(lines.length - 10)];

export function displayText(v: YamlValue | undefined, limit: number, full: boolean): string {
  const text = v === undefined ? "?" : scalarText(v);
  const out = Array.from(text, (ch) => (pyPrintable(ch) ? ch : " ")).join("");
  return full ? out : shown(out, limit);
}
