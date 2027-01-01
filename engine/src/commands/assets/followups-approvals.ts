import { partitions, windowsOf } from "../../commands-routing/reviewer-pacing.ts";
import { isWholeDecimal, preference, pyRepr } from "../../core/entry.ts";
import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import type { GrantAccess } from "../../outcomes/need-offer.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { emergencyAccess, emergencyTarget } from "../../reviewer-selection/emergency-grants.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { parseInstant } from "../../supervision/text.ts";
import { inferredFamily, quotaGroups } from "./followup-pools.ts";
import { scalarText } from "./followups-render.ts";

/** Hour 24, which only Python 3.14 reads. */
export const hour24 = pythonRegex(
  String.raw`^[0-9]{4}-?(?:[0-9]{2}-?[0-9]{2}|W[0-9]{2}(?:-?[0-9])?)[^0-9]24`,
);
const duration = pythonRegex(String.raw`^([1-9][0-9]{0,5})([mhdw])\Z`);
const seconds: Record<string, number> = { m: 60, h: 3600, d: 86400, w: 604800 };
const aliases = new Map([
  ["weekly", "7d"],
  ["seven_day", "7d"],
  ["five_hour", "5h"],
  ["session", "5h"],
  ["daily", "1d"],
]);
const percent = (v: YamlValue | undefined): v is number =>
  typeof v === "number" && v >= 0 && v <= 100;
type PoolId = (id: string) => string;

/** When a dated approval ends. Hour 24 names no time. */
export function fixedTime(raw: YamlValue | undefined): number | undefined {
  if (typeof raw !== "string" || raw.startsWith("0000") || hour24.test(raw)) return undefined;
  const stamp = parseInstant(raw);
  // The approval reader also knows week dates, but drops microseconds.
  return stamp?.offset === true ? stamp.micros / 1000 : models.approvalExpiry(raw);
}

export function scopeSamples(scope: YamlMap): YamlMap[] {
  const windows = windowsOf(scope);
  return (windows.length ? windows : [scope]).filter(
    (sample) => !models.truthy(sample.get("informational")),
  );
}

function readingScopes(pool: YamlMap, model: YamlMap | undefined): YamlMap[] {
  const split = partitions(pool);
  if (!model) return split ? quotaGroups(pool) : [pool, ...quotaGroups(pool)];
  const group = models.modelGroup(pool, scalarText(model.get("id")), model);
  if (group && quotaGroups(pool).includes(group)) return split ? [group] : [group, pool];
  const family = inferredFamily(pool);
  return !split && (!family || family === model.get("family")) ? [pool] : [];
}

export function windowLabel(value: YamlValue | undefined): string {
  return models.truthy(value) ? scalarText(value) : "";
}

export function windowKey(raw: string): string | number {
  const folded = strip(raw).toLowerCase();
  const label = aliases.get(folded) ?? folded;
  const match = duration.exec(label);
  return match ? Number(match[1]) * (seconds[match[2] ?? ""] ?? 0) : label;
}

export function scopeKeys(pool: YamlMap, scope: YamlMap): string[] {
  const group = scope === pool ? undefined : scope.get("name");
  const name =
    typeof group === "string"
      ? pyRepr(group)
      : scalarText(group) +
        (typeof group === "number" && isWholeDecimal(scope, "name") ? ".0" : "");
  const prefix = `(${pyRepr(scalarText(pool.get("id")))}, ${name}, `;
  const raw = scopeSamples(scope).map((s) => windowLabel(s.get("window")));
  const keys = raw.map(windowKey);
  return keys.map((key, i) => {
    const selected = keys.indexOf(key) === keys.lastIndexOf(key) ? key : (raw[i] ?? "");
    return prefix + (typeof selected === "number" ? String(selected) : pyRepr(selected)) + ")";
  });
}

const scopeShape = pythonRegex(
  String.raw`^\('[A-Za-z0-9._/-]+', (None|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"), ([1-9][0-9]*|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\)\Z`,
);
const scopeToken = pythonRegex(
  String.raw`\\(?:x[0-9a-f]{2}|u[0-9a-f]{4}|U[0-9a-f]{8}|.)|[^\\]`,
  "g",
);

function canonicalScopeLiteral(literal: string): boolean {
  const quote = literal.charAt(0);
  if (quote !== "'" && quote !== '"') return true;
  const body = literal.slice(1, -1);
  const expected = body.includes("'") && !body.includes('"') ? '"' : "'";
  if (quote !== expected) return false;
  // Check repr one code point at a time so adjacent surrogate escapes stay distinct.
  return (body.match(scopeToken) ?? []).every((token) => {
    if (token === "\\" + quote || ["\\\\", "\\t", "\\n", "\\r"].includes(token)) return true;
    if (!token.startsWith("\\")) return pyRepr(token).slice(1, -1) === token;
    const code = Number.parseInt(token.slice(2), 16);
    return code <= 0x10ffff && pyRepr(String.fromCodePoint(code)).slice(1, -1) === token;
  });
}

export function canonicalBoundScope(scope: YamlValue | undefined): scope is string {
  if (typeof scope !== "string" || Array.from(scope).length > 4096) return false;
  const match = scopeShape.exec(scope);
  return (
    match !== null && canonicalScopeLiteral(match[1] ?? "") && canonicalScopeLiteral(match[2] ?? "")
  );
}

export function resetScope(key: string): string {
  const window = scopeShape.exec(key)?.[2] ?? "";
  return key.slice(0, -window.length - 1) + "'reset')";
}

function validBoundRow(row: YamlValue): boolean {
  return (
    row instanceof Map &&
    row.size >= 2 &&
    canonicalBoundScope(row.get("scope")) &&
    [...row.keys()].every((key) => ["scope", "resets_at", "used_percent"].includes(key)) &&
    (!row.has("resets_at") || fixedTime(row.get("resets_at")) !== undefined) &&
    (!row.has("used_percent") || percent(row.get("used_percent")))
  );
}

function boundActive(
  entry: YamlMap,
  assets: YamlMap,
  rows: YamlMap[],
  target: string,
  model: YamlMap | undefined,
  now: models.Now,
  poolId: PoolId,
): boolean {
  const bound = entry.get("bound");
  const margin = preference(assets, "approvals.reset_drop_margin");
  if (!Array.isArray(bound) || !bound.length || !bound.every(validBoundRow)) return false;
  if (margin !== undefined && (!percent(margin) || margin <= 0)) return false;
  if (entry.has("backstop") && (fixedTime(entry.get("backstop")) ?? -Infinity) <= now.ms)
    return false;
  const keys = new Set<YamlValue>();
  for (const row of bound) if (row instanceof Map) keys.add(row.get("scope") ?? null);
  if (keys.size !== bound.length) return false;
  return rows.some((pool) => {
    if (!model && pool.get("id") !== poolId(target.slice(0, -2))) return false;
    return readingScopes(pool, model).some((scope) =>
      scopeKeys(pool, scope).some((key) => keys.has(key)),
    );
  });
}

/** The highest use among the pool's readings, when every one of them is known. */
export function tightestUse(pool: YamlMap | undefined): number | undefined {
  const scopes = pool === undefined ? [] : readingScopes(pool, undefined);
  let tightest: number | undefined;
  for (const sample of scopes.flatMap(scopeSamples)) {
    const used = sample.get("used_percent");
    if (!percent(used)) return undefined;
    tightest = Math.max(tightest ?? 0, used);
  }
  return tightest;
}

/** Whether a grant's `when` holds with quota readings alone; any task condition fails it. */
export function headroomAllows(entry: YamlMap, pool: YamlMap | undefined): boolean {
  if (!entry.has("when")) return true;
  const when = entry.get("when");
  if (!(when instanceof Map)) return false;
  if (when.size === 0) return true;
  const minimum = when.get("min_headroom");
  if (when.size !== 1 || !percent(minimum)) return false;
  const used = tightestUse(pool);
  return used !== undefined && used + minimum <= 100;
}

/** The emergency approvals in force at `now`, whatever their `when` says. */
export function currentGrants(
  assets: YamlMap,
  catalog: YamlMap,
  now: models.Now,
  poolId: PoolId,
): { target: string; entry: YamlMap }[] {
  const rows = models.pools(assets);
  const entries = preference(assets, "approved_emergency");
  const targets = emergencyTarget(catalog);
  const entriesByModel = models.catalogModels(catalog);
  return (Array.isArray(entries) ? entries : []).flatMap((entry) => {
    const target = entry instanceof Map ? entry.get("target") : entry;
    if (typeof target !== "string" || !targets.valid(target)) return [];
    if (!(entry instanceof Map)) return [{ target, entry: new Map<string, YamlValue>() }];
    if (
      [...entry.keys()].some(
        (key) => !["target", "when", "until", "bound", "backstop"].includes(key),
      )
    )
      return [];
    const until = entry.get("until");
    if (until === "next-reset") {
      const model = entriesByModel.find((m) => m.get("id") === targets.model(target));
      if (!boundActive(entry, assets, rows, target, model, now, poolId)) return [];
    } else {
      if (entry.has("bound") || entry.has("backstop")) return [];
      if (entry.has("until") && (fixedTime(until) ?? -Infinity) <= now.ms) return [];
    }
    return [{ target, entry }];
  });
}

/** Follow-up reads have quota context and no role, risk or complexity context. */
export function followupApprovalAccess(
  assets: YamlMap,
  catalog: YamlMap,
  now: models.Now,
  poolId: PoolId,
): GrantAccess {
  const rows = models.pools(assets);
  const active = currentGrants(assets, catalog, now, poolId);
  const byProvider = new Map<string, ReturnType<typeof emergencyAccess>>();
  return (model, provider) => {
    const id = poolId(provider);
    let access = byProvider.get(id);
    if (!access) {
      const pool = models.providerConfig(rows, id);
      access = emergencyAccess(
        active.filter(({ entry }) => headroomAllows(entry, pool)).map(({ target }) => target),
        catalog,
      );
      byProvider.set(id, access);
    }
    return access(model, provider, poolId);
  };
}
