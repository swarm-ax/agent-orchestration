import { existsSync } from "node:fs";

import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { effectivePreference, scopedProviders } from "./followups-actions.ts";
import { cloneMap, dateMs, offsetMinutes } from "./followups-archive.ts";
import { readiness } from "./followups-readiness.ts";
import { cap, field, planHolds } from "./followups-render.ts";

export { shellQuote as shQuote } from "../../supervision/text.ts";
const expirePreference = "followups.expire_after_days";
export function isExpired(
  entry: YamlMap,
  assets: YamlMap,
  nowMs: number,
  harness: string | undefined,
): boolean {
  const raw = effectivePreference(assets, expirePreference, harness);
  const days = typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 7;
  const stamp = dateMs(entry);
  return days > 0 && stamp !== undefined && (nowMs - stamp) / 1000 > days * 86_400;
}
export function stampUnseen(entries: YamlValue[], nowIso: string): boolean {
  let changed = false;
  for (const [i, entry] of entries.entries()) {
    if (entry instanceof Map && dateMs(entry) === undefined) {
      entries[i] = cloneMap(entry).set("seen_at", nowIso);
      changed = true;
    }
  }
  return changed;
}

export type ListingContext = {
  args: { vals: ReadonlyMap<string, string>; flags: ReadonlySet<string> };
  harness: string | undefined;
  assetsPath: string;
  catalog: string;
  plans: string;
  nowMs: number;
  nowIso: string;
};
export function listFollowups(assets: YamlMap, entries: YamlMap[], ctx: ListingContext): string[] {
  const harnesses = assets.get("harnesses");
  const scope = harnesses instanceof Map ? harnesses.get(ctx.harness ?? "") : undefined;
  const prefs = scope instanceof Map ? scope.get("preferences") : undefined;
  if (prefs instanceof Map && [...prefs.keys()].some((key) => key !== expirePreference))
    deferNow("harness preferences need Python for followup listing");
  try {
    const { lines, holds, count } = followupSummary(assets, entries, ctx);
    const actions = [...holds];
    const clear = "then clear each with followups --done <ref>";
    if (count) actions.push(`run the ${count} due follow-up(s) above, ${clear}`);
    const suffix = ctx.args.vals.has("--available")
      ? ""
      : "; pass --available to check this harness";
    return [...lines, `action: ${actions.join("; ") || "no follow-up is due" + suffix}`];
  } catch (error) {
    if (error instanceof models.Defer) deferNow(error.message);
    throw error;
  }
}
export function followupSummary(
  assets: YamlMap,
  entries: YamlMap[],
  ctx: ListingContext,
): { lines: string[]; holds: string[]; count: number } {
  const { vals, flags } = ctx.args;
  const now: models.Now = { ms: ctx.nowMs, offsetMinutes: offsetMinutes(ctx.nowIso) };
  const available = vals.get("--available")?.split(",").map(strip).filter(Boolean);
  const path = ctx.catalog || skillFile("catalog.yaml");
  const catalog = existsSync(path)
    ? models.loadCatalog(path, ctx.assetsPath)
    : new Map<string, YamlValue>();
  const projected = scopedProviders(assets, ctx.harness);
  const view = models.viewed(projected, []);
  const ready = readiness(view.assets, catalog, available, now, view.poolId);
  const full = flags.has("--full");
  const dueOnly = flags.has("--due");
  const checked = entries
    .map((entry) => ({ entry, ...ready(entry) }))
    .filter((e) => !dueOnly || e.usable !== "");
  const holdEntries = checked.map(({ entry }) => entry);
  const holds = planHolds(ctx.plans, holdEntries);
  const exposed = models.exposedModels(catalog, projected, available);
  const groups = new Map<string, string[]>();
  const due: string[] = [];
  const pending: string[] = [];
  let count = 0;
  for (const { entry, matched, usable } of checked) {
    if (holds.has(entry)) continue;
    const kind = field(entry, "kind", "review");
    const ref = field(entry, "ref", "");
    const raw = field(entry, "needs", available === undefined ? "None" : "");
    const need = needLabel(raw, available, exposed);
    if (available !== undefined && usable) {
      count++;
      if (full) due.push(`followup due: [${kind}] ${ref} (needs ${need}; usable via ${usable})`);
      else {
        const key = `followup due: [${kind}] via ${usable}: `;
        const refs = groups.get(key) ?? [];
        refs.push(ref);
        groups.set(key, refs);
      }
    } else if (available === undefined || matched) {
      const wait = usable
        ? `usable in assets via ${usable}; pass --available to check this harness`
        : `after ${models.truthy(entry.get("after")) ? field(entry, "after", "") : "next reset"}`;
      pending.push(`followup pending: needs ${need} — [${kind}] ${ref} (${wait})`);
    }
  }
  const grouped = Array.from(groups, ([key, refs]) => key + cap(refs, full).join(", "));
  const lines = cap(due.concat(grouped), full).concat(pending);
  if (!dueOnly && !lines.length) lines.push("no followups");
  return { lines: cap(lines, full), holds: [...new Set(holds.values())], count };
}

export function needLabel(
  need: string,
  available: readonly string[] | undefined,
  exposed: readonly YamlMap[] | undefined,
): string {
  if (available === undefined) return need;
  if (need.startsWith("!")) {
    const [other, tier = ""] = need.slice(1).split("/");
    if (exposed?.some((m) => models.family(m) === other) !== true)
      return `another family at ${tier}`;
  }
  if (need.startsWith("provider:")) {
    const pool = need.slice(9).split("/")[0];
    return available.some((pair) => pair.split(":")[0] === pool) ? need : "a matching model";
  }
  return need;
}

export function rejectFlowListing(text: string): void {
  const nonemptyFlow = (line: string) =>
    line.startsWith("followups: [") && !line.startsWith("followups: []");
  if (text.split("\n").some(nonemptyFlow)) deferNow("flow-style followups");
}

export function rejectUnknown(unknown: string[]): never {
  const stderr = `usage: orch.py [-h] <command> ...\norch.py: error: unrecognized arguments: ${unknown.join(" ")}\nsee python3 ${skillFile("scripts/orch.py")} followups --help for supported flags\n`;
  return finish(handled(2, [], stderr));
}
export { followupOrigin } from "./followups-actions.ts";
export { cap, scalarText } from "./followups-render.ts";
export type { PyObject } from "./followups-gate-io.ts";
export { toGatePy } from "./followups-gates.ts";
