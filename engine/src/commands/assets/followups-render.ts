import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pyPrintable } from "../../host/text.ts";
import { more, shown } from "../../supervision/text.ts";
import { scanPlan } from "../plans/plan-file.ts";
import {
  holdOf,
  matchingPauseScope,
  pauseLayout,
  readPauseSnapshot,
  readRecords,
  type PauseSnapshot,
} from "../plans/records.ts";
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
  const paused = stems.flatMap((stem) => {
    const path = join(dir, stem + ".md");
    const plan = pauseIO(() => {
      const real = realpathSync(path);
      return { ...scanPlan(real), path };
    });
    if (plan.span === undefined) return [];
    const records = readRecords(plan).records;
    if (records.size === 0) return [];
    const layout = pauseLayout(plan);
    if (layout?.columns.has("id") === false && layout.rows.some((row) => !row.wide))
      deferNow("legacy plan items need Python");
    let snapshot: PauseSnapshot | undefined;
    return [
      {
        path,
        match: (ref: string, thread: string) =>
          matchingPauseScope(plan, layout, records, ref, thread, () => {
            snapshot ??= pauseIO(() => readPauseSnapshot(path));
            return snapshot.threads;
          }),
      },
    ];
  });
  if (paused.length === 0) return holds;
  for (const entry of entries) {
    const rawRef = entry.get("ref");
    const rawThread = entry.get("thread");
    const ref = typeof rawRef === "string" ? rawRef : "";
    const thread = typeof rawThread === "string" ? rawThread : "";
    if (ref === "" && thread === "") continue;
    for (const { path, match } of paused) {
      const scope = match(ref, thread);
      if (scope === undefined) continue;
      holds.set(entry, holdOf(path, scope));
      break;
    }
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
