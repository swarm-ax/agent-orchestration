// Pure expired-lockout clearing and sample merge helpers for K6 `probe` (#618).
import { partitions } from "../../commands-routing/reviewer-pacing.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { parseTime, scopeState, type Now } from "../../reviewer-selection/quota.ts";
import { deferNow } from "../shared/result.ts";
import { editProviderLines, type YamlFieldValue } from "./provider-edit.ts";

export type ProbeSample = {
  readonly used_percent: number;
  readonly window: string;
  readonly resets_at?: string;
  readonly status?: string;
  readonly windows?: readonly unknown[];
  readonly spend_observed?: boolean;
};
export type EmitItem = { readonly text: string; readonly compact: boolean };
export type ProbeCtx = { readonly now: Now; readonly nowIso: string; readonly emits: EmitItem[] };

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
const tsOf = (v: YamlValue | undefined, now: Now): number => parseTime(v, now) ?? Infinity;
const isCarrier = (g: YamlMap): boolean =>
  isMap(g.get("exhausted_models")) &&
  (g.get("exhausted_models") as YamlMap).size > 0 &&
  !CARRIER.some((k) => g.has(k));
const isErrEx = (e: YamlMap): boolean => {
  const u = strOf(e, "exhausted_until");
  return (
    strOf(e, "status") === "exhausted" &&
    has(u) &&
    (has(strOf(e, "status_note")) ||
      e.get("unparsed") === true ||
      has(strOf(e, "unparsed")) ||
      u !== strOf(e, "resets_at"))
  );
};
const toField = (v: YamlValue): YamlFieldValue =>
  v === null || typeof v !== "object"
    ? v
    : Array.isArray(v)
      ? v.map(toField)
      : new Map([...v].map(([k, val]) => [k, toField(val)]));
const emitAll = (emits: EmitItem[], pid: string, names: readonly string[], msg: string): void => {
  for (const n of names) emits.push({ text: `${pid} (${n}): ${msg}`, compact: true });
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

function clearGroups(rawGroups: readonly YamlValue[], now: Now) {
  const [clearedNames, clearedLocks, kept]: [string[], string[], YamlMap[]] = [[], [], []];
  for (const raw of rawGroups) {
    if (!isMap(raw)) continue;
    const g = new Map(raw.entries());
    const st = strOf(g, "status") === "exhausted" ? scopeState(g, now) : undefined;
    if (st?.expired === true) {
      g.set("status", st.status);
      for (const k of ["exhausted_until", "status_note", "unparsed"]) g.delete(k);
      if (tsOf(g.get("resets_at"), now) <= now.ms) g.delete("resets_at");
      clearedNames.push(strOf(g, "name") ?? "group");
    }
    const locks = g.get("exhausted_models");
    if (isMap(locks) && locks.size > 0) {
      const carrier = isCarrier(g);
      const live = new Map(
        [...locks].filter(
          ([k, v]) => (parseTime(v, now) ?? now.ms) > now.ms || (clearedLocks.push(k), false),
        ),
      );
      if (live.size > 0) g.set("exhausted_models", live);
      else {
        g.delete("exhausted_models");
        if (carrier && !g.has("policy")) continue;
        if (carrier) g.set("unprobed", true);
      }
    }
    kept.push(g);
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
  const best = summarize(groups, ctx.now);
  const keepErr = isErrEx(p) && !pExp;
  const stAfter = keepErr ? "exhausted" : (strOf(best, "status") ?? strOf(p, "status") ?? "ok");
  const fields: Record<string, YamlFieldValue> = { groups: groups.map(toField), status: stAfter };
  const clear = keepErr ? dropR : [...dropR, "status_note", "unparsed"];
  const until = strOf(best, "exhausted_until") ?? strOf(best, "resets_at");
  if (!keepErr && stAfter === "exhausted" && has(until)) fields.exhausted_until = until;
  else if (!keepErr) clear.push("exhausted_until");
  if (reportP)
    ctx.emits.push({ text: `${pid}: expired lockout cleared -> ${stAfter}`, compact: true });
  emitAll(ctx.emits, pid, clearedNames, "expired lockout cleared -> ok");
  return editProviderLines(lines, pid, fields, ctx.nowIso, clear);
}

const shouldReportProvider = (p: YamlMap, pExp: boolean, clearedCount: number): boolean =>
  pExp &&
  (clearedCount === 0 ||
    has(strOf(p, "status_note")) ||
    p.get("unparsed") === true ||
    has(strOf(p, "unparsed")));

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
    );
    emitAll(ctx.emits, pid, locks, "expired individual lockout cleared -> ok");
  }
  const { status: pSt, expired: pExp } = scopeState(p, ctx.now);
  const reportP = shouldReportProvider(p, pExp, names.length);
  if (groups.length > 0 && partitions(p))
    return clearPart(next, p, pid, groups, names, pExp, reportP, ctx);
  if (names.length > 0) {
    next = editProviderLines(next, pid, { groups: groups.map(toField) }, ctx.nowIso, []);
    emitAll(ctx.emits, pid, names, "expired lockout cleared -> ok");
  }
  if (pExp) {
    const dropR = tsOf(p.get("resets_at"), ctx.now) <= ctx.now.ms ? ["resets_at"] : [];
    next = editProviderLines(next, pid, { status: pSt }, ctx.nowIso, [
      "exhausted_until",
      "status_note",
      "unparsed",
      ...dropR,
    ]);
    if (reportP)
      ctx.emits.push({ text: `${pid}: expired lockout cleared -> ${pSt}`, compact: true });
  }
  return next;
}

function keepErrEx(prev: YamlMap, st: string, s: ProbeSample, now: Now): boolean {
  if (!isErrEx(prev) || st === "exhausted" || s.window === "reset" || s.used_percent === 0)
    return false;
  if ((parseTime(prev.get("exhausted_until"), now) ?? 0) <= now.ms) return false;
  const prevPct = numOf(prev, "used_percent");
  if (prevPct !== undefined && s.used_percent < prevPct) return false;
  const [pr, nr] = [parseTime(prev.get("resets_at"), now), parseTime(s.resets_at, now)];
  return !(strOf(prev, "window") === s.window && pr !== undefined && nr !== undefined && nr > pr);
}

export function mergeSample(
  lines: string[],
  p: YamlMap,
  pid: string,
  s: ProbeSample,
  low: number,
  ex: number,
  ctx: ProbeCtx,
): { lines: string[]; status: string } {
  if (s.windows !== undefined || s.spend_observed === true)
    deferNow("windowed or spend probe merge defers to Python");
  let st =
    s.status === "exhausted"
      ? "exhausted"
      : s.used_percent >= ex
        ? "exhausted"
        : s.used_percent >= low
          ? "low"
          : "ok";
  const keepErr = keepErrEx(p, st, s, ctx.now);
  if (keepErr) st = "exhausted";
  else if (p.get("manual_reset") === true && st === "exhausted" && s.status !== "exhausted")
    st = "low";
  const fields: Record<string, YamlFieldValue> = {
    status: st,
    used_percent: s.used_percent,
    window: s.window,
  };
  const clear = [
    "windows",
    "observed_at",
    "spend_note",
    ...(has(s.resets_at) ? [] : ["resets_at"]),
  ];
  if (has(s.resets_at)) fields.resets_at = s.resets_at;
  if (keepErr) fields.exhausted_until = strOf(p, "exhausted_until");
  else if (st === "exhausted" && has(s.resets_at)) {
    fields.exhausted_until = s.resets_at;
    clear.push("status_note", "unparsed");
  } else clear.push("exhausted_until", "status_note", "unparsed");
  const eff = keepErr ? strOf(p, "exhausted_until") : s.resets_at;
  ctx.emits.push({
    text: `${pid}: ${st} (${s.used_percent}% of ${s.window}${has(eff) ? `, resets ${eff}` : ""})`,
    compact: st !== "ok",
  });
  return { lines: editProviderLines(lines, pid, fields, ctx.nowIso, clear), status: st };
}
