import { existsSync } from "node:fs";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { effectivePreference, scopedProviders } from "./followups-actions.ts";
import { cloneMap, dateMs, offsetMinutes } from "./followups-archive.ts";
import { readiness } from "./followups-readiness.ts";
import { cap, field, planHolds } from "./followups-render.ts";

export { shellQuote as shQuote } from "../../supervision/text.ts";
const expirePreference = "followups.expire_after_days";
export function followupExpiryDays(assets: YamlMap, harness?: string): number {
  const raw = effectivePreference(assets, expirePreference, harness);
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 7;
}
export function isExpired(
  entry: YamlMap,
  assets: YamlMap,
  nowMs: number,
  harness?: string,
): boolean {
  const days = followupExpiryDays(assets, harness);
  const stamp = dateMs(entry);
  return days > 0 && stamp !== undefined && (nowMs - stamp) / 1000 > days * 86_400;
}
export function stampUnseen(
  entries: YamlValue[],
  nowIso: string,
  unseen = (entry: YamlMap) => dateMs(entry) === undefined,
): boolean {
  let changed = false;
  for (const [i, entry] of entries.entries()) {
    if (entry instanceof Map && unseen(entry)) {
      entries[i] = cloneMap(entry).set("seen_at", nowIso);
      changed = true;
    }
  }
  return changed;
}

export type ListingContext = {
  args: { vals: ReadonlyMap<string, string>; flags: ReadonlySet<string> };
  harness: string | undefined;
  available: string[] | undefined;
  assetsPath: string;
  catalog: string;
  plans: string;
  nowMs: number;
  nowIso: string;
};
export function listFollowups(assets: YamlMap, entries: YamlMap[], ctx: ListingContext): string[] {
  try {
    const now = { ms: ctx.nowMs, offsetMinutes: offsetMinutes(ctx.nowIso) };
    const { lines, holds, count } = followupSummary(assets, entries, now, ctx);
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
function followupSummary(
  assets: YamlMap,
  entries: YamlMap[],
  now: models.Now,
  ctx: ListingContext,
): { lines: string[]; holds: string[]; count: number } {
  const { flags } = ctx.args;
  const effective = effectiveAssets(assets, ctx.harness);
  effective.assets.delete("harnesses");
  const path = ctx.catalog || skillFile("catalog.yaml");
  const catalog = existsSync(path)
    ? models.loadCatalog(path, ctx.assetsPath)
    : new Map<string, YamlValue>();
  const projected = scopedProviders(effective.assets, ctx.harness);
  return renderFollowups(projected, entries, now, {
    catalog,
    available: ctx.available,
    plans: ctx.plans,
    full: flags.has("--full"),
    dueOnly: flags.has("--due"),
  });
}

type ReportOptions = {
  catalog: YamlMap;
  available: string[] | undefined;
  plans: string;
  full: boolean;
  dueOnly: boolean;
  checkActivePauses?: boolean;
};

/** Render a read-only decision from one effective asset view and its loaded catalog. */
export function renderFollowups(
  assets: YamlMap,
  entries: YamlMap[],
  now: models.Now,
  { catalog, available, plans, full, dueOnly, checkActivePauses = false }: ReportOptions,
): { lines: string[]; holds: string[]; count: number } {
  const view = models.viewed(assets, []);
  const ready = readiness(view.assets, catalog, available, now, view.poolId, !dueOnly);
  const checked = entries
    .map((entry) => ({ entry, ...ready(entry) }))
    .filter((e) => !dueOnly || e.usable !== "");
  const paused = planHolds(plans, checkActivePauses ? entries : checked.map(({ entry }) => entry));
  const holds = new Set<string>();
  const needsLabels =
    !dueOnly ||
    (full && available !== undefined && checked.some(({ entry }) => !paused.has(entry)));
  const exposed = needsLabels ? models.exposedModels(catalog, assets, available) : undefined;
  const groups = new Map<string, string[]>();
  const due: string[] = [];
  const pending: string[] = [];
  let count = 0;
  for (const { entry, matched, usable } of checked) {
    const hold = paused.get(entry);
    if (hold !== undefined) {
      holds.add(hold);
      continue;
    }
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
  return { lines: cap(lines, full), holds: [...holds], count };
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
