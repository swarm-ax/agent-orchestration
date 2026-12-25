import {
  isErrorExhaustion as qErr,
  parseTime,
  recoveredInProbe,
  type Scope,
} from "../../circuit/quota-status.ts";
import { pyRepr as rawRepr } from "../../core/policy-text.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { norm } from "../../reviewer-selection/text.ts";
import { deferNow } from "../shared/result.ts";

type Rec = Record<string, unknown>;
export type ProbeNow = { readonly ms: number; readonly offsetMinutes: number };
export type ProbeRecord = Omit<Scope, "status" | "windows" | "window" | "used_percent"> & {
  readonly [k: string]: unknown;
  readonly name?: string;
  readonly status?: string;
  readonly window?: string | null;
  readonly used_percent?: number | null;
  readonly informational?: boolean;
  readonly models?: readonly string[];
  readonly windows?: readonly ProbeRecord[];
  readonly groups?: readonly ProbeRecord[];
  readonly unmatched?: readonly string[];
  readonly exhausted_models?: Readonly<Record<string, string | null | undefined>>;
};
export type { ProbeRecord as ProbeGroup, ProbeRecord as ProbeScope, ProbeRecord as ProbeWindow };
export type QuotaSampleRow = {
  provider: string;
  window: string | null;
  used_percent: number;
  resets_at: string | null;
  informational?: true;
  group?: string;
};
export type ProbeEmit = { text: string; compact: boolean; short?: string; policyChange?: boolean };
export type PolicyNoticeFn = (n: string, o: unknown, nw: string, s: readonly ProbeRecord[]) => void;
export type WindowStatuses = { summary: ProbeRecord; windows: ProbeRecord[] };

export const STATUS_RANK: Readonly<Record<string, number>> = { ok: 0, low: 1, exhausted: 2 };
const P_ORDER = ["ending", "spend-first", "normal", "preserve", "avoid"];
const POOL = ["status", "used_percent", "window", "windows", "exhausted_until", "resets_at"];
const FRAC = pythonRegex(String.raw`\.([0-9]+)`);
const DIGIT = pythonRegex(String.raw`[0-9]`);
const NON0 = pythonRegex(String.raw`[1-9]`);
const UNPROBED = pythonRegex(String.raw`(?: \(unprobed\)(?: [0-9]+)?)+(?=\n?\Z)`);
const ISO = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]+)?)?(?:Z|[+-][0-9]{2}:[0-9]{2})?)?\Z`,
);

const nil = (v: unknown): v is null | undefined => v === undefined || v === null;
const isDict = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);
const hasK = (o: Rec, k: string): boolean => Object.hasOwn(o, k) && o[k] !== undefined;
const pyT = (v: unknown): boolean =>
  Boolean(v) && (Array.isArray(v) ? v.length > 0 : isDict(v) ? Object.keys(v).length > 0 : true);
const nKey = (v: unknown): string =>
  nil(v) ? "none" : typeof v === "string" ? norm(v) : deferNow("norm");
export const isErrorExhaustion = (e: unknown): boolean => isDict(e) && qErr(e);
const strOf = (v: unknown): string => (typeof v === "string" ? v : "");
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const isLockCarrier = (g: unknown): boolean =>
  isDict(g) && pyT(g.exhausted_models) && !POOL.some((k) => hasK(g, k));
export const policyOnlyGroup = (g: ProbeRecord): boolean =>
  pyT(g.unprobed) || (hasK(g, "policy") && !POOL.some((k) => hasK(g, k)));
export const groupModelNames = (g: ProbeRecord): string[] => {
  const r = pyT(g.models) ? g.models : [g.name];
  return Array.isArray(r) ? r.filter((m): m is string => typeof m === "string" && m !== "") : [];
};
export const quotaStatus = (p: number, lo: number, ex = 100): "ok" | "low" | "exhausted" =>
  p >= ex ? "exhausted" : p >= lo ? "low" : "ok";
export const sampledWindows = (s: ProbeRecord): ProbeRecord[] =>
  Array.isArray(s.windows) ? s.windows.filter((w): w is ProbeRecord => isDict(w)) : [];
export const windowUsage = (r: ProbeRecord): number | undefined =>
  isNum(r.used_percent) && r.used_percent >= 0 && r.used_percent <= 100
    ? r.used_percent
    : undefined;
const resetOf = (g: ProbeRecord): unknown =>
  pyT(g.exhausted_until) ? g.exhausted_until : g.resets_at;

const pyRepr = (v: unknown): string =>
  nil(v) ? "None" : typeof v === "string" ? rawRepr(v) : deferNow("repr");

export function parseMs(v: unknown, now: ProbeNow): number | undefined {
  if (nil(v)) return undefined;
  const t = typeof v === "string" ? strip(v) : deferNow("timestamp");
  if (!t) return undefined;
  if (!ISO.test(t)) return DIGIT.test(t) ? deferNow("timestamp") : undefined;
  const f = FRAC.exec(t)?.[1] ?? "";
  if (f.length > 3 && NON0.test(f.slice(3))) deferNow("sub-ms");
  const base = parseTime(t, now.offsetMinutes);
  return base === null ? undefined : base + (f ? Number(f.slice(0, 3).padEnd(3, "0")) : 0);
}

export function restrictivePolicy(ps: readonly unknown[]): string {
  if (!ps.length) deferNow("policies");
  let best = "avoid";
  let rank = -1;
  for (const x of ps) {
    const p = typeof x === "string" ? x : "avoid";
    const i = P_ORDER.indexOf(p);
    const r = i < 0 ? 2 : i;
    if (r > rank) [best, rank] = [p, r];
  }
  return best;
}

export function modelLockedUntil(g: ProbeRecord, mid: string, now: ProbeNow): number | undefined {
  if (nil(g.exhausted_models)) return undefined;
  if (!isDict(g.exhausted_models)) deferNow("exhausted_models");
  const vs = Object.entries(g.exhausted_models).flatMap(([k, v]) => {
    const m = nKey(k) === nKey(mid) ? parseMs(v, now) : undefined;
    return m === undefined ? [] : [m];
  });
  const u = vs.length ? Math.max(...vs) : undefined;
  return u !== undefined && u > now.ms ? u : undefined;
}

export function probeWindowStatuses(
  s: ProbeRecord,
  lo: number,
  ex: number,
  man: boolean,
): WindowStatuses {
  const raw = sampledWindows(s);
  const ws: ProbeRecord[] = raw.map((w): ProbeRecord => {
    const status: string = pyT(w.informational)
      ? "ok"
      : w.status === "exhausted"
        ? "exhausted"
        : isNum(w.used_percent)
          ? quotaStatus(w.used_percent, lo, ex)
          : deferNow("used_percent");
    const copy: Rec = {};
    for (const [k, v] of Object.entries(w)) copy[k] = v;
    copy.status = status;
    return copy;
  });
  const blk = ws.filter((w) => w.status === "exhausted");
  const rk = (w: ProbeRecord): [number, string] => [pyT(w.resets_at) ? 0 : 1, strOf(w.resets_at)];
  const summary = blk.reduce((b, c) => {
    const [a, d] = [rk(b), rk(c)];
    return d[0] > a[0] || (d[0] === a[0] && d[1] > a[1]) ? c : b;
  }, blk[0] ?? s);
  if (man)
    for (const w of blk)
      if (!raw.some((r) => r.window === w.window && r.status === "exhausted"))
        (w as Rec).status = "low";
  return { summary, windows: ws };
}

export function summarizeGroups(gs: readonly ProbeRecord[], now: ProbeNow): ProbeRecord {
  const obs = gs.filter((g) => !pyT(g.unprobed));
  const non = obs.filter((g) => !isLockCarrier(g));
  const cs = non.length ? non : obs;
  if (!cs.length) return {};
  const key = (g: ProbeRecord): [number, number, number] => {
    const rk = hasK(g, "status") ? (STATUS_RANK[String(g.status)] ?? 0) : 0;
    const rt = (parseMs(resetOf(g), now) ?? Infinity) / 1000;
    const p = pyT(g.used_percent) ? g.used_percent : 0;
    if (!isNum(p)) deferNow("used_percent");
    return rk === 2 ? [rk, rt, p] : [rk, p, rt];
  };
  return cs.reduce((b, c) => {
    const [a, d] = [key(b), key(c)];
    return d[0] < a[0] || (d[0] === a[0] && (d[1] < a[1] || (d[1] === a[1] && d[2] < a[2])))
      ? c
      : b;
  });
}

export function scopeRecoveredInProbe(
  prev: ProbeRecord,
  status: string,
  percent: number,
  win: string | null | undefined,
  reset: string | null | undefined,
  now: ProbeNow,
): boolean {
  parseMs(prev.resets_at, now);
  parseMs(reset, now);
  const prevScope: Scope = {
    ...(isNum(prev.used_percent) ? { used_percent: prev.used_percent } : {}),
    ...(typeof prev.window === "string" ? { window: prev.window } : {}),
    resets_at: prev.resets_at ?? null,
  };
  return recoveredInProbe(
    prevScope,
    { status, percent, ...(!nil(win) ? { window: win } : {}), resetsAt: reset ?? null },
    now.offsetMinutes,
  );
}

export function keepErrorExhaustion(
  prev: ProbeRecord,
  st: string,
  pct: number,
  win: string | null | undefined,
  reset: string | null | undefined,
  now: ProbeNow,
): boolean {
  const u = isErrorExhaustion(prev) ? parseMs(prev.exhausted_until, now) : undefined;
  return u !== undefined && u > now.ms && !scopeRecoveredInProbe(prev, st, pct, win, reset, now);
}

export function quotaSamples(provider: string, res: ProbeRecord): QuotaSampleRow[] {
  const grp = hasK(res, "groups");
  if (grp && !Array.isArray(res.groups)) deferNow("groups");
  const rows: QuotaSampleRow[] = [];
  for (const sc of grp ? (res.groups ?? []) : [res]) {
    if (!isDict(sc)) deferNow("scope");
    const sw = sampledWindows(sc);
    for (const r of sw.length ? sw : [sc]) {
      const used = windowUsage(r);
      if (used !== undefined)
        rows.push({
          provider,
          window: typeof r.window === "string" ? r.window : null,
          used_percent: used,
          resets_at: typeof r.resets_at === "string" ? r.resets_at : null,
          ...(pyT(r.informational) ? { informational: true as const } : {}),
          ...(grp ? { group: String(sc.name ?? "") } : {}),
        });
    }
  }
  return rows;
}

export function noticePolicyChange(
  ap: string,
  pid: string,
  emit: (e: ProbeEmit) => void,
  n: string,
  o: unknown,
  nw: string,
  srcs: readonly ProbeRecord[],
): void {
  if (o === nw) return;
  const cs = [
    ...new Set(
      srcs
        .filter((g) => restrictivePolicy([g.policy]) === nw)
        .map((g) => `${policyOnlyGroup(g) ? "policy-only group" : "group"} ${pyRepr(g.name)}`),
    ),
  ];
  const nr = pyRepr(n);
  emit({
    text: `warning: ${pid} group ${nr} policy changed from ${String(o)} to ${nw} after merging overlapping ${cs.join(", ")}; to revert, set providers[${pid}].groups[${nr}].policy: ${String(o)} in ${ap} and remove the overlapping policy before the next probe if its source group is still listed`,
    compact: true,
    policyChange: true,
  });
}

export function keepUnprobedPolicies(
  ex: readonly ProbeRecord[],
  per: readonly ProbeRecord[],
  notice?: PolicyNoticeFn,
): ProbeRecord[] {
  const out: ProbeRecord[] = per.map((g) => ({ ...g }));
  const present = new Set(out.flatMap((g) => (g.models ?? []).map(nKey)));
  const names = new Set(out.map((g) => nKey(g.name)));
  const kept = new Map<string, Rec>();
  for (const eg of ex) {
    if (!hasK(eg, "policy")) continue;
    const ms = (
      pyT(eg.models) ? (eg.models ?? []) : pyT(eg.name) ? [eg.name as string] : []
    ).filter((m) => !present.has(nKey(m)));
    if (!ms.length) continue;
    const key = [...new Set(ms.map(nKey))].sort().join("\0");
    const pv = kept.get(key);
    if (pv) {
      const np = restrictivePolicy([pv.policy, eg.policy]);
      notice?.(strOf(pv.name), pv.policy, np, [eg]);
      pv.policy = np;
      continue;
    }
    let name = pyT(eg.name) ? strOf(eg.name) : (ms[0] ?? "");
    if (names.has(nKey(name))) {
      const b = `${name.replace(UNPROBED, "")} (unprobed)`;
      name = b;
      for (let i = 2; names.has(nKey(name)); i++) name = `${b} ${i}`;
    }
    const e: Rec = { name, models: ms, policy: eg.policy, unprobed: true };
    out.push(e);
    kept.set(key, e);
    names.add(nKey(name));
  }
  return out;
}
