import { partitions, windowsOf } from "../../commands-routing/reviewer-pacing.ts";
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { catalogModels } from "../../reviewer-selection/entry.ts";
import {
  approvalScopes,
  approvalStamp,
  bindingError,
  validPercent,
} from "../ops/check-approval-scopes.ts";
import { deferNow } from "../shared/result.ts";
import { admitAssetsMapping, resolvePoolId } from "./admit.ts";
import { writeApprovalLists } from "./approvals-edit.ts";
import {
  canonicalBoundScope,
  resetScope,
  scopeKeys,
  scopeSamples,
  windowKey,
  windowLabel,
} from "./followups-approvals.ts";
import { probeTime, type probeClock } from "./probe-clock.ts";
import { updateTopUpdated } from "./provider-edit.ts";

type Clock = ReturnType<typeof probeClock>;
type Scopes = ReturnType<typeof approvalScopes>;
type Reading = { key: string; pool: string; reset: bigint | undefined; used: number | undefined };
export type PendingList = { keep: YamlValue[]; grants: Map<number, PendingGrant> };
export type PendingGrant = {
  entry: YamlMap;
  target: string;
  model: string | undefined;
  until: string;
};

export function backstopReached(entry: YamlMap, clock: Clock): boolean {
  if (entry.has("bound") && bindingError(entry.get("bound")) !== undefined)
    deferNow("unsupported approval binding");
  if (!entry.has("backstop")) return false;
  const end = approvalStamp(entry.get("backstop"));
  if (!end) deferNow("unsupported approval backstop");
  return end.micros <= clock.micros;
}

function absolute(scopes: Scopes, window: string, clock: Clock, observed: ReadonlySet<string>) {
  const wanted = windowKey(window);
  let winner:
    | { reset: NonNullable<ReturnType<typeof probeTime>>; id: YamlValue | undefined }
    | undefined;
  for (const { pool, scope } of scopes) {
    for (const sample of [scope, ...windowsOf(scope)]) {
      const label = sample.get("window");
      if (wanted !== "" && windowKey(windowLabel(label)) !== wanted) continue;
      const reset = probeTime(sample.get("resets_at"), clock.now.offsetMinutes);
      if (!reset || reset.micros <= clock.micros || (winner && reset.micros >= winner.reset.micros))
        continue;
      winner = { reset, id: pool.get("id") };
    }
  }
  if (winner && (typeof winner.id !== "string" || !observed.has(winner.id)))
    deferNow("approval reset belongs to an unobserved provider");
  return winner?.reset.iso;
}

function readings(scopes: Scopes, observed: ReadonlySet<string>, clock: Clock): YamlMap[] {
  const rows: YamlMap[] = [];
  for (const { pool, scope } of scopes) {
    const id = pool.get("id");
    if (typeof id !== "string" || !observed.has(id) || (pool === scope && partitions(pool)))
      continue;
    const keys = scopeKeys(pool, scope);
    for (const [i, sample] of scopeSamples(scope).entries()) {
      const key = keys[i];
      if (!canonicalBoundScope(key)) deferNow("unknown approval scope");
      const row: YamlMap = new Map([["scope", key]]);
      const reset = probeTime(sample.get("resets_at"), clock.now.offsetMinutes);
      if (reset) row.set("resets_at", reset.iso);
      const used = sample.get("used_percent");
      if (validPercent(used)) row.set("used_percent", used);
      if (row.size > 1) rows.push(row);
    }
  }
  if (rows.length && bindingError(rows) !== undefined) deferNow("ambiguous approval readings");
  return rows;
}

function reading(row: YamlValue): Reading {
  if (!(row instanceof Map)) deferNow("missing approval reading");
  const key = row.get("scope");
  if (!canonicalBoundScope(key)) deferNow("unknown approval scope");
  const used = row.get("used_percent");
  return {
    key,
    pool: key.slice(2, key.indexOf("'", 2)),
    reset: approvalStamp(row.get("resets_at"))?.micros,
    used: validPercent(used) ? used : undefined,
  };
}

function ended(
  bound: YamlValue[],
  rows: YamlMap[],
  observed: ReadonlySet<string>,
  now: bigint,
  margin: number,
) {
  const current = new Map(rows.map(reading).map((r) => [r.key, r]));
  const baseline = bound.map(reading);
  const surviving = new Set(baseline.filter((r) => current.has(r.key)).map((r) => r.pool));
  if (current.size && !surviving.size) return true;
  for (const old of baseline) {
    if (!observed.has(old.pool)) continue;
    if (!surviving.has(old.pool)) return true;
    const sample = current.get(old.key);
    const drop = old.used !== undefined && sample?.used !== undefined ? old.used - sample.used : 0;
    if (drop >= margin) return true;
    if (old.reset === undefined) continue;
    if (sample?.reset !== undefined && sample.reset - old.reset > 60_000_000n) return true;
    const resetKey = resetScope(old.key);
    if (now >= old.reset && (sample?.reset === undefined || drop > 0 || current.has(resetKey)))
      return true;
  }
  return false;
}

function bind(
  grant: PendingGrant,
  assets: YamlMap,
  catalog: YamlMap,
  observed: ReadonlySet<string>,
  clock: Clock,
) {
  const { entry, target, model, until } = grant;
  const id = resolvePoolId(assets, target.endsWith(":*") ? target.slice(0, -2) : target);
  const match =
    model === undefined ? undefined : catalogModels(catalog).find((m) => m.get("id") === model);
  if (model !== undefined && !match) deferNow("unknown approval model");
  const scopes = approvalScopes(assets, id, match);
  if (until !== "next-reset") {
    const iso = absolute(scopes, until.slice(6), clock, observed);
    return iso !== undefined ? new Map(entry).set("until", iso) : entry;
  }
  const rows = readings(scopes, observed, clock);
  const bound = entry.get("bound");
  if (!Array.isArray(bound)) return rows.length ? new Map(entry).set("bound", rows) : entry;
  const configured = preference(assets, "approvals.reset_drop_margin");
  const margin = configured === undefined ? 20 : configured;
  return ended(
    bound,
    rows,
    observed,
    clock.micros,
    validPercent(margin) && margin > 0 ? margin : Infinity,
  )
    ? undefined
    : entry;
}

export function bindResets(
  pending: Map<string, PendingList>,
  lines: string[],
  catalog: YamlMap,
  observed: ReadonlySet<string>,
  clock: Clock,
  notices: { text: string; compact: boolean }[],
): string[] {
  if (!pending.size) return lines;
  const assets = admitAssetsMapping(lines.join("\n"), undefined, { probe: true });
  const updates = new Map<string, YamlValue[]>();
  for (const [key, list] of Array.from(pending)) {
    const after: YamlValue[] = [];
    for (const [index, value] of list.keep.entries()) {
      const item = list.grants.get(index);
      if (item === undefined) {
        after.push(value);
        continue;
      }
      const result = bind(item, assets, catalog, observed, clock);
      if (result !== item.entry) updates.set(key, after);
      if (result) after.push(result);
      else
        notices.push({
          text: `advisory: grant ${item.target} ended at observed reset ${clock.seconds}`,
          compact: true,
        });
    }
  }
  return updates.size ? updateTopUpdated(writeApprovalLists(lines, updates), clock.seconds) : lines;
}
