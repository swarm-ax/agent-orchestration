import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { byCodePoint } from "../landing/forge/py-value.ts";
import { deferNow } from "../shared/result.ts";
import { planTarget } from "../shared/sandbox.ts";
import { decisions, questionSince, rejectedIds, type Candidate } from "./decision-entries.ts";
import { cellOf, extraColumns, type Host } from "./item-meta.ts";
import { decisionKeys, planRepo } from "./plan-fields.ts";
import { plansDirectory, scanPlan, type Plan, type PlansEnv } from "./plan-file.ts";
import { itemsLayout, type Layout, type Row } from "./table.ts";

export { dumpRejected, rejectedIds } from "./decision-entries.ts";

function otherPlans(dir: string, own: string): Plan[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return deferNow("decision plans directory cannot be listed");
  }
  const seen = new Set([own]);
  return names.sort(byCodePoint).flatMap((name) => {
    if (!name.endsWith(".md") || name.endsWith(".log.md")) return [];
    const file = join(dir, name);
    if (statSync(file, { throwIfNoEntry: false })?.isDirectory() === true) return [];
    const path = planTarget(file);
    if (path === undefined || seen.has(path)) return [];
    seen.add(path);
    return [scanPlan(path)];
  });
}

export function candidates(
  env: PlansEnv,
  host: Host,
  plansDir: string | undefined,
  plan: Plan,
  layout: Layout,
  row: Row,
  rejected: ReadonlySet<string>,
): Candidate[] {
  const keysFor = (p: Plan, l: Layout, r: Row) =>
    decisionKeys(cellOf(r, l.columns, "ref"), planRepo(p, host.defaultRepo), host.forgeBatch);
  const keys = keysFor(plan, layout, row);
  const found = decisions(layout, row, rejected);
  if (keys.size === 0) return found;
  for (const other of [plan, ...otherPlans(plansDirectory(env, plansDir), plan.path)]) {
    const table = other === plan ? layout : itemsLayout(other, true);
    if (table === undefined) continue;
    const duplicate = new Set<string>();
    const seen = new Set<string>();
    for (const candidate of table.rows) {
      if (seen.has(candidate.id)) duplicate.add(candidate.id);
      seen.add(candidate.id);
    }
    for (const candidate of table.rows) {
      if (!candidate.wide || duplicate.has(candidate.id) || (other === plan && candidate === row))
        continue;
      if ([...keysFor(other, table, candidate)].some((key) => keys.has(key)))
        found.push(...decisions(table, candidate, rejected));
    }
  }
  return found;
}

export function reuseMatches(
  env: PlansEnv,
  host: Host,
  plansDir: string | undefined,
  plan: Plan,
  layout: Layout,
  row: Row,
  question: string | undefined,
  text: string,
  key: string | undefined,
): boolean {
  if (key === undefined || key === "") return true;
  if (question === undefined) return false;
  const extra = extraColumns(layout);
  const rejected = rejectedIds(cellOf(row, extra, "rejected_decisions"));
  if (rejected === undefined) return false;
  const since = questionSince(cellOf(row, extra, "asked_at"));
  const fresh = candidates(env, host, plansDir, plan, layout, row, rejected)
    .filter(
      (entry) =>
        entry.item === row.id && entry.decision.question === question && entry.stamp >= since,
    )
    .sort((left, right) => right.stamp - left.stamp);
  const latest = fresh[0];
  if (latest === undefined || latest.decision.text !== text) return false;
  const tied = fresh.filter((entry) => entry.stamp === latest.stamp);
  if (tied.some((entry) => entry.decision.text !== text)) return false;
  if (tied.some((entry) => entry.id !== latest.id))
    return deferNow("tied answer sources need Python");
  return latest.id === key;
}
