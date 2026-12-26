import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pyPrintable } from "../../host/text.ts";
import { more, shown } from "../../supervision/text.ts";
import { viewPlan } from "../plans/plan-file.ts";
import { holdOf, itemHolds } from "../plans/records.ts";
import { itemsLayout } from "../plans/table.ts";
import { deferNow } from "../shared/result.ts";

export function scalarText(value: YamlValue | undefined): string {
  if (value === undefined || value === null) return "None";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "True" : "False";
  return deferNow("non-scalar followup field");
}
export const field = (entry: YamlMap, key: string, fallback: string): string =>
  entry.has(key) ? scalarText(entry.get(key)) : fallback;

export function planHolds(dir: string, entries: YamlMap[]): Map<YamlMap, string> {
  const holds = new Map<YamlMap, string>();
  if (entries.length === 0 || !existsSync(dir)) return holds;
  const names = readdirSync(dir).sort();
  const paused = [];
  for (const name of names) {
    if (!name.endsWith(".md") || name.endsWith(".log.md")) continue;
    const path = join(dir, name);
    const plan = viewPlan(path);
    if (plan.span === undefined) continue;
    const layout = itemsLayout(plan);
    const records = itemHolds(plan, layout);
    if (records.size === 0) continue;
    if (names.includes(name.slice(0, -3) + ".threads.json"))
      deferNow("pause snapshot needs Python");
    paused.push({ name, path, layout, records });
  }
  for (const entry of entries) {
    const ref = field(entry, "ref", "");
    if (paused.length && (ref.includes("/") || ref.includes("#")))
      deferNow("paused forge ref needs Python");
    paused.some(({ name, path, layout, records }) => {
      if (field(entry, "thread", "") !== "" && entry.get("thread") !== null)
        deferNow("paused thread matching needs Python");
      const row = layout?.rows.find(
        (item) => item.id === ref || item.cells[layout.columns.get("ref") ?? -1] === ref,
      );
      if (records.has("plan") && (row !== undefined || ref === name.slice(0, -3)))
        holds.set(entry, holdOf(path, "plan"));
      else if (row !== undefined && records.has(`item ${row.id}`))
        holds.set(entry, holdOf(path, `item ${row.id}`));
      return holds.has(entry);
    });
  }
  return holds;
}

export const cap = (lines: string[], full: boolean): string[] =>
  full || lines.length <= 10 ? lines : [...lines.slice(0, 10), more(lines.length - 10)];

export function displayText(v: YamlValue | undefined, limit: number, full: boolean): string {
  const out = Array.from(v === undefined ? "?" : scalarText(v), (ch) =>
    pyPrintable(ch) ? ch : " ",
  ).join("");
  return full ? out : shown(out, limit);
}
