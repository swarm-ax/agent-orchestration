// Pure expired-lockout clearing helpers for K6 native `probe` writer (#618).
import { partitions } from "../../commands-routing/reviewer-pacing.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { scopeStateWithReader, type Now } from "../../reviewer-selection/quota.ts";
import { parseMs } from "./probe-sample-helpers.ts";
import { editProviderLines, type YamlFieldValue } from "./provider-edit.ts";

export type ProbeCtx = {
  readonly admitted?: YamlMap;
  readonly now: Now;
  readonly nowIso: string;
  readonly emits: string[];
};

const CARRIER = ["status", "used_percent", "window", "windows", "exhausted_until", "resets_at"];
const rankOf = (s: string): number => (s === "exhausted" ? 2 : s === "low" ? 1 : 0);

export const isMap = (v: YamlValue | undefined): v is YamlMap => v instanceof Map;
export const has = (s: string | undefined): s is string => s !== undefined && s !== "";
export const strOf = (m: YamlMap, k: string): string | undefined =>
  typeof m.get(k) === "string" ? (m.get(k) as string) : undefined;
const numOf = (m: YamlMap, k: string): number | undefined => {
  const v = m.get(k);
  return typeof v === "number" && !Number.isNaN(v) ? v : undefined;
};
const tsOf = (v: YamlValue | undefined, now: Now): number => parseMs(v, now) ?? Infinity;

function cloneMap(source: YamlMap): YamlMap {
  const out: YamlMap = new Map();
  source.forEach((v, k) => out.set(k, v));
  return out;
}

function toField(v: YamlValue): YamlFieldValue {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(toField);
  const out = new Map<string, YamlFieldValue>();
  v.forEach((val, k) => out.set(k, toField(val)));
  return out;
}

const isCarrier = (g: YamlMap): boolean => {
  const locks = g.get("exhausted_models");
  return isMap(locks) && locks.size > 0 && !CARRIER.some((k) => g.has(k));
};

const hasUnparsed = (m: YamlMap): boolean =>
  m.get("unparsed") === true || has(strOf(m, "unparsed"));

const isErrEx = (e: YamlMap): boolean => {
  const u = strOf(e, "exhausted_until");
  return (
    strOf(e, "status") === "exhausted" &&
    has(u) &&
    (has(strOf(e, "status_note")) || hasUnparsed(e) || u !== strOf(e, "resets_at"))
  );
};

const shouldReport = (p: YamlMap, pExp: boolean, clearedCount: number): boolean =>
  pExp && (clearedCount === 0 || has(strOf(p, "status_note")) || hasUnparsed(p));

const emitAll = (emits: string[], pid: string, names: readonly string[], msg: string): void => {
  for (const n of names) emits.push(`${pid} (${n}): ${msg}`);
};

function summarize(groups: readonly YamlMap[], now: Now): YamlMap {
  const obs = groups.filter((g) => g.get("unprobed") !== true);
  const list = obs.some((g) => !isCarrier(g)) ? obs.filter((g) => !isCarrier(g)) : obs;
  const key = (g: YamlMap): number[] => {
    const r = rankOf(strOf(g, "status") ?? "ok");
    const ts = tsOf(strOf(g, "exhausted_until") ?? strOf(g, "resets_at"), now) / 1000;
    const pct = numOf(g, "used_percent") ?? 0;
    return r === 2 ? [r, ts, pct] : [r, pct, ts];
  };
  let best = list[0];
  let bk = best === undefined ? [] : key(best);
  for (const g of list.slice(1)) {
    const gk = key(g);
    const i = gk.findIndex((v, idx) => v !== bk[idx]);
    if (i !== -1 && (gk[i] ?? 0) < (bk[i] ?? 0)) [best, bk] = [g, gk];
  }
  return best ?? new Map();
}

function clearLocks(g: YamlMap, now: Now, clearedLocks: string[]): boolean {
  const locks = g.get("exhausted_models");
  if (!isMap(locks) || locks.size === 0) return true;
  const carrier = isCarrier(g);
  const live: YamlMap = new Map();
  for (const [k, v] of Array.from(locks)) {
    if ((parseMs(v, now) ?? now.ms) > now.ms) live.set(k, v);
    else clearedLocks.push(k);
  }
  if (live.size > 0) {
    g.set("exhausted_models", live);
    return true;
  }
  g.delete("exhausted_models");
  if (carrier && !g.has("policy")) return false;
  if (carrier) g.set("unprobed", true);
  return true;
}

function clearGroups(rawGroups: readonly YamlValue[], now: Now) {
  const [clearedNames, clearedLocks, kept]: [string[], string[], YamlMap[]] = [[], [], []];
  for (const raw of rawGroups) {
    if (!isMap(raw)) continue;
    const g = cloneMap(raw);
    const st =
      strOf(g, "status") === "exhausted" ? scopeStateWithReader(g, now, parseMs) : undefined;
    if (st?.expired === true) {
      g.set("status", st.status);
      for (const k of ["exhausted_until", "status_note", "unparsed"]) g.delete(k);
      if (tsOf(g.get("resets_at"), now) <= now.ms) g.delete("resets_at");
      clearedNames.push(strOf(g, "name") ?? "group");
    }
    if (clearLocks(g, now, clearedLocks)) kept.push(g);
  }
  return { groups: kept, clearedNames, clearedLocks };
}

function clearPart(
  lines: string[],
  p: YamlMap,
  pid: string,
  groups: readonly YamlMap[],
  clearedNames: readonly string[],
  pExp: boolean,
  reportP: boolean,
  ctx: ProbeCtx,
): string[] {
  if (clearedNames.length === 0 && !pExp) return lines;
  const dropR = tsOf(p.get("resets_at"), ctx.now) <= ctx.now.ms ? ["resets_at"] : [];
  const sum = summarize(groups, ctx.now);
  const best = sum.size > 0 ? sum : p;
  const keepErr = isErrEx(p) && !pExp;
  const stAfter = keepErr ? "exhausted" : (strOf(best, "status") ?? "ok");
  const fields: Record<string, YamlFieldValue> = { groups: groups.map(toField) };
  const clear = keepErr ? dropR : [...dropR, "status_note", "unparsed"];
  const until = strOf(best, "exhausted_until") ?? strOf(best, "resets_at");
  if (!keepErr && stAfter === "exhausted" && has(until)) fields.exhausted_until = until;
  else if (!keepErr) clear.push("exhausted_until");
  fields.status = stAfter;
  if (reportP) ctx.emits.push(`${pid}: expired lockout cleared -> ${stAfter}`);
  emitAll(ctx.emits, pid, clearedNames, "expired lockout cleared -> ok");
  return editProviderLines(lines, pid, fields, ctx.nowIso, clear, ctx.admitted);
}

/** Clear expired provider, group, and individual model lockouts on one provider block. */
export function clearProvider(lines: string[], p: YamlMap, pid: string, ctx: ProbeCtx): string[] {
  let next = lines;
  const rawG = p.get("groups");
  const res = Array.isArray(rawG) && rawG.length > 0 ? clearGroups(rawG, ctx.now) : undefined;
  const [groups, names, locks] = [
    res?.groups ?? [],
    res?.clearedNames ?? [],
    res?.clearedLocks ?? [],
  ];
  if (locks.length > 0) {
    next = editProviderLines(
      next,
      pid,
      groups.length > 0 ? { groups: groups.map(toField) } : {},
      ctx.nowIso,
      groups.length > 0 ? [] : ["groups"],
      ctx.admitted,
    );
    emitAll(ctx.emits, pid, locks, "expired individual lockout cleared -> ok");
  }
  const { status: pSt, expired: pExp } = scopeStateWithReader(p, ctx.now, parseMs);
  const reportP = shouldReport(p, pExp, names.length);
  if (groups.length > 0 && partitions(p))
    return clearPart(next, p, pid, groups, names, pExp, reportP, ctx);
  if (names.length > 0) {
    next = editProviderLines(
      next,
      pid,
      { groups: groups.map(toField) },
      ctx.nowIso,
      [],
      ctx.admitted,
    );
    emitAll(ctx.emits, pid, names, "expired lockout cleared -> ok");
  }
  if (pExp) {
    const dropR = tsOf(p.get("resets_at"), ctx.now) <= ctx.now.ms ? ["resets_at"] : [];
    next = editProviderLines(
      next,
      pid,
      { status: pSt },
      ctx.nowIso,
      ["exhausted_until", "status_note", "unparsed", ...dropR],
      ctx.admitted,
    );
    if (reportP) ctx.emits.push(`${pid}: expired lockout cleared -> ${pSt}`);
  }
  return next;
}

export function hasInvalidGroupValues(providers: readonly YamlMap[]): boolean {
  for (const p of providers) {
    const groups = p.get("groups");
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!isMap(g)) continue;
      const name = g.get("name");
      if (name !== undefined && name !== null && typeof name !== "string") return true;
      if (!has(typeof name === "string" ? name : undefined)) continue;
      const pct = g.get("used_percent");
      if (pct !== undefined && pct !== null && (typeof pct !== "number" || !Number.isFinite(pct)))
        return true;
      const models = g.get("models");
      if (Array.isArray(models) && models.some((m) => typeof m !== "string")) return true;
    }
  }
  return false;
}
