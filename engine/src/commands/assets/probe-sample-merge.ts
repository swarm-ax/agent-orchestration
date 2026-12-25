import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import * as h from "./probe-sample-helpers.ts";
import type { ProbeEmit, ProbeGroup, ProbeNow, ProbeScope, Rec } from "./probe-sample-helpers.ts";

export type PolicyNoticeFn = (n: string, o: unknown, nw: string, s: readonly ProbeGroup[]) => void;
export type MergeSampleResult = {
  fields: Rec;
  clear: string[];
  emits: ProbeEmit[];
  tallyDelta: Record<string, number>;
  worst: number;
};
type Base = { manualReset: boolean; exhaustedThreshold: number; now: ProbeNow };
type MatchOpts = Base & {
  threshold: number;
  policyGroups?: readonly ProbeGroup[];
  notice?: PolicyNoticeFn;
};
type MergeOpts = Base & {
  assetsPath: string;
  pid: string;
  threshold: number;
  worst: number;
  cfg?: Readonly<Rec>;
};

const UNPROBED = pythonRegex(String.raw`(?: \(unprobed\)(?: [0-9]+)?)+(?=\n?\Z)`);
const em = (text: string, compact = false, short?: string): ProbeEmit =>
  short === undefined ? { text, compact } : { text, compact, short };
const wOf = (w: number, st: string) =>
  st === "exhausted" ? Math.max(w, 4) : st === "low" ? Math.max(w, 3) : w;
const lockF = (f: Rec, c: string[], st: string, r: unknown, k: boolean, pu: unknown) => {
  if (k) f.exhausted_until = pu;
  else if (st === "exhausted" && h.pyT(r)) {
    f.exhausted_until = r;
    c.push("status_note", "unparsed");
  } else c.push("exhausted_until", "status_note", "unparsed");
};

export function noticePolicyChange(
  ap: string,
  pid: string,
  emit: (e: ProbeEmit) => void,
  n: string,
  o: unknown,
  nw: string,
  srcs: readonly ProbeGroup[],
): void {
  if (o === nw) return;
  const cs = [
    ...new Set(
      srcs
        .filter((g) => h.restrictivePolicy([g.policy]) === nw)
        .map((g) => `${h.policyOnlyGroup(g) ? "policy-only group" : "group"} ${h.pyRepr(g.name)}`),
    ),
  ];
  const nr = h.pyRepr(n);
  emit({
    text: `warning: ${pid} group ${nr} policy changed from ${String(o)} to ${nw} after merging overlapping ${cs.join(", ")}; to revert, set providers[${pid}].groups[${nr}].policy: ${String(o)} in ${ap} and remove the overlapping policy before the next probe if its source group is still listed`,
    compact: true,
    policyChange: true,
  });
}

export function keepUnprobedPolicies(
  ex: readonly ProbeGroup[],
  per: readonly ProbeGroup[],
  notice?: PolicyNoticeFn,
): ProbeGroup[] {
  const out: ProbeGroup[] = per.map((g) => ({ ...g }));
  const present = new Set(out.flatMap((g) => (g.models ?? []).map(h.nKey)));
  const names = new Set(out.map((g) => h.nKey(g.name)));
  const kept = new Map<string, Rec>();
  for (const eg of ex) {
    if (!h.hasK(eg, "policy")) continue;
    const ms = (
      h.pyT(eg.models) ? (eg.models ?? []) : h.pyT(eg.name) ? [eg.name as string] : []
    ).filter((m) => !present.has(h.nKey(m)));
    if (!ms.length) continue;
    const key = [...new Set(ms.map(h.nKey))].sort().join("\0");
    const pv = kept.get(key);
    if (pv) {
      const np = h.restrictivePolicy([pv.policy, eg.policy]);
      notice?.(h.strOf(pv.name), pv.policy, np, [eg]);
      pv.policy = np;
      continue;
    }
    let name = h.pyT(eg.name) ? h.strOf(eg.name) : (ms[0] ?? "");
    if (names.has(h.nKey(name))) {
      const b = `${name.replace(UNPROBED, "")} (unprobed)`;
      name = b;
      for (let i = 2; names.has(h.nKey(name)); i++) name = `${b} ${i}`;
    }
    const e: Rec = { name, models: ms, policy: eg.policy, unprobed: true };
    out.push(e);
    kept.set(key, e);
    names.add(h.nKey(name));
  }
  return out;
}

function overlapPolicy(
  e: Rec,
  g: ProbeGroup,
  pv: ProbeGroup | undefined,
  pool: readonly ProbeGroup[],
  notice: PolicyNoticeFn | undefined,
): void {
  const mks = new Set((g.models ?? []).map(h.nKey));
  const ov = pool.filter(
    (x) => h.hasK(x, "policy") && h.groupModelNames(x).some((m) => mks.has(h.nKey(m))),
  );
  if (pv !== undefined && h.hasK(pv, "policy") && !ov.includes(pv)) ov.push(pv);
  if (!ov.length) return;
  const np = h.restrictivePolicy(ov.map((x) => x.policy));
  e.policy = np;
  const pr = pv !== undefined && !h.policyOnlyGroup(pv) ? pv : {};
  notice?.(h.strOf(g.name), h.hasK(pr, "policy") ? pr.policy : "normal", np, ov);
}

function findPrevIdx(
  ex: readonly ProbeGroup[],
  mm: ReadonlyMap<string, number>,
  matched: Set<number>,
  name: string,
  models: readonly unknown[],
): number {
  const byName = ex.findIndex((eg) => !h.pyT(eg.unprobed) && h.nKey(eg.name) === h.nKey(name));
  const idx =
    byName >= 0
      ? byName
      : (models.map((m) => mm.get(h.nKey(m))).find((i) => i !== undefined && !matched.has(i)) ??
        -1);
  if (idx >= 0) matched.add(idx);
  return idx;
}

function matchOne(
  ex: readonly ProbeGroup[],
  mm: ReadonlyMap<string, number>,
  matched: Set<number>,
  g: unknown,
  o: MatchOpts,
): ProbeGroup {
  if (!h.isDict(g) || typeof g.name !== "string" || !Array.isArray(g.models)) deferNow("group");
  const grp = g as ProbeGroup;
  const models = g.models as readonly unknown[];
  const idx = findPrevIdx(ex, mm, matched, g.name, models);
  const pv = idx >= 0 ? ex[idx] : undefined;
  const { summary: s, windows } = h.probeWindowStatuses(
    grp,
    o.threshold,
    o.exhaustedThreshold,
    o.manualReset,
  );
  const [pct, win] = [s.used_percent, s.window];
  if (!h.isNum(pct) || typeof win !== "string") deferNow("pct/win");
  const reset = typeof s.resets_at === "string" ? s.resets_at : undefined;
  const rSt = h.quotaStatus(pct, o.threshold, o.exhaustedThreshold);
  const keep = pv !== undefined && h.keepErrorExhaustion(pv, rSt, pct, win, reset, o.now);
  const st = keep ? "exhausted" : o.manualReset && rSt === "exhausted" ? "low" : rSt;
  const e: Rec = { name: g.name, models, status: st, used_percent: pct, window: win };
  overlapPolicy(e, grp, pv, o.policyGroups ?? ex, o.notice);
  if (windows.length) e.windows = windows;
  if (reset !== undefined && reset !== "") e.resets_at = reset;
  if (keep) {
    e.exhausted_until = pv.exhausted_until;
    if (h.pyT(pv.status_note)) e.status_note = pv.status_note;
    if (h.pyT(pv.unparsed)) e.unparsed = true;
  }
  return e;
}

export function matchSampleGroups(
  ex: readonly ProbeGroup[],
  res: ProbeScope,
  o: MatchOpts,
): { matchedIds: number[]; persistedGroups: ProbeGroup[] } {
  if (!Array.isArray(res.groups)) deferNow("groups");
  const mm = new Map<string, number>();
  for (const [i, eg] of ex.entries()) for (const m of eg.models ?? []) mm.set(h.nKey(m), i);
  const matched = new Set<number>();
  const out = res.groups.map((g) => matchOne(ex, mm, matched, g, o));
  return { matchedIds: [...matched].sort((a, b) => a - b), persistedGroups: out };
}

export function preserveProviderLock(
  p: ProbeScope,
  ex: readonly ProbeGroup[],
  per: readonly ProbeGroup[],
  st: string,
  o: Base,
): { keepProvErr: boolean; status: string } {
  const { manualReset: man, exhaustedThreshold: ext, now } = o;
  const pu = h.isErrorExhaustion(p) ? h.parseMs(p.exhausted_until, now) : undefined;
  if (pu === undefined || pu <= now.ms) return { keepProvErr: false, status: st };
  const byN = new Map(
    ex.filter((g) => !h.pyT(g.unprobed) && h.pyT(g.name)).map((g) => [h.nKey(g.name), g]),
  );
  const obs = per.filter((g) => !h.pyT(g.unprobed));
  const ok =
    obs.every((g) => g.status !== "exhausted" && (g.window === "reset" || g.used_percent === 0)) ||
    obs.some((g) => {
      const pv = byN.get(h.nKey(g.name));
      if (
        !pv ||
        g.status === "exhausted" ||
        h.nil(g.used_percent) ||
        (man && g.used_percent >= ext)
      )
        return false;
      return h.nil(pv.used_percent)
        ? pv.status === "exhausted"
        : pv.used_percent > 0 &&
            h.scopeRecoveredInProbe(
              pv,
              g.status ?? "ok",
              g.used_percent,
              g.window,
              g.resets_at,
              now,
            );
    });
  return ok ? { keepProvErr: false, status: st } : { keepProvErr: true, status: "exhausted" };
}

function carryLocks(all: readonly ProbeGroup[], per: ProbeGroup[], now: ProbeNow): ProbeGroup[] {
  const cs: ProbeGroup[] = [];
  for (const eg of all) {
    if (h.nil(eg.exhausted_models)) continue;
    if (!h.isDict(eg.exhausted_models)) deferNow("exhausted_models");
    for (const [mid, until] of Object.entries(eg.exhausted_models)) {
      if (h.modelLockedUntil(eg, mid, now) === undefined) continue;
      let t = per.find(
        (g) => !h.pyT(g.unprobed) && (g.models ?? []).some((x) => h.nKey(x) === h.nKey(mid)),
      );
      if (!t) {
        t = { name: mid, models: [mid], ...(h.hasK(eg, "policy") ? { policy: eg.policy } : {}) };
        cs.push(t);
      }
      (t as Rec).exhausted_models = { ...t.exhausted_models, [mid]: until };
    }
  }
  return cs;
}

function emitGroups(
  emits: ProbeEmit[],
  pid: string,
  status: string,
  eff: string,
  obs: readonly ProbeGroup[],
  unmatched: readonly string[],
): void {
  const bad = obs.filter((g) => g.status !== "ok").map((g) => h.strOf(g.name));
  const usable = obs.filter((g) => g.status !== "exhausted").length;
  const rMsg = status === "exhausted" && eff ? `, resets ${eff}` : "";
  const head = `${pid}: ${status} (${usable}/${obs.length} groups usable${rMsg})`;
  emits.push(
    em(
      head,
      status !== "ok" || bad.length > 0,
      `${head}${bad.length ? ` [not ok: ${bad.join(", ")}]` : ""}`,
    ),
  );
  for (const g of obs) {
    const gr = h.strOf(h.resetOf(g));
    const d = [
      !h.nil(g.used_percent) && !h.nil(g.window) ? `${h.fmtN(g.used_percent)}% of ${g.window}` : "",
      gr ? `resets ${gr}` : "",
    ].filter(Boolean);
    emits.push(
      em(
        `  group ${h.strOf(g.name)}: ${g.status ?? "ok"}${d.length ? ` (${d.join(", ")})` : ""} [${(g.models ?? []).join(", ")}]`,
      ),
    );
  }
  if (unmatched.length)
    emits.push(em(`  note: unmatched model names kept as-is: ${unmatched.join(", ")}`));
}

function spendNote(p: ProbeScope, res: ProbeScope): string {
  if (!h.pyT(res.spend_observed)) return "";
  if (!h.nil(res.status_note) && typeof res.status_note !== "string") deferNow("status_note");
  const [day, base] = [p.resets_day, h.strOf(res.status_note)];
  return typeof day === "number" && Number.isInteger(day) && day >= 1 && day <= 31
    ? `${base ? `${base}; ` : ""}monthly reset day ${day} (time unknown)`
    : base;
}

export function mergeGroupSample(
  p: ProbeScope,
  res: ProbeScope,
  o: MergeOpts & { cfg: Readonly<Rec> },
): MergeSampleResult {
  const emits: ProbeEmit[] = [];
  const notice: PolicyNoticeFn = (n, old, nw, s) =>
    noticePolicyChange(o.assetsPath, o.pid, (e) => emits.push(e), n, old, nw, s);
  const all = Array.isArray(p.groups) ? p.groups.filter((g) => h.isDict(g)) : [];
  const ex = all.filter((g) => !h.isLockCarrier(g));
  const { matchedIds, persistedGroups } = matchSampleGroups(ex, res, {
    ...o,
    policyGroups: all,
    notice,
  });
  const ms = new Set(matchedIds);
  const kept: ProbeGroup[] = h.pyT(o.cfg.group)
    ? ex
        .filter((g, i) => !ms.has(i) && !h.pyT(g.unprobed))
        .map((g) => ({ ...g, status: typeof g.status === "string" ? g.status : "ok" }))
    : [];
  const per = keepUnprobedPolicies(all, [...persistedGroups, ...kept], notice);
  const carriers = carryLocks(all, per, o.now);
  const best = h.summarizeGroups(per, o.now);
  const rAt = h.resetOf(best);
  const { keepProvErr, status } = preserveProviderLock(
    p,
    ex,
    per,
    typeof best.status === "string" ? best.status : "ok",
    o,
  );
  const obs = per.filter((g) => !h.pyT(g.unprobed));
  const fields: Rec = {
    status,
    groups: [...obs, ...carriers, ...per.filter((g) => h.pyT(g.unprobed))],
  };
  const clear: string[] = [];
  for (const k of ["used_percent", "window", "resets_at"] as const)
    if (k === "resets_at" ? !h.pyT(best[k]) : h.nil(best[k])) clear.push(k);
    else fields[k] = best[k];
  lockF(fields, clear, status, rAt, keepProvErr, p.exhausted_until);
  emitGroups(
    emits,
    o.pid,
    status,
    h.strOf(keepProvErr ? p.exhausted_until : rAt),
    obs,
    res.unmatched ?? [],
  );
  return { fields, clear, emits, tallyDelta: { [status]: 1 }, worst: wOf(o.worst, status) };
}

export function mergeAccountSample(
  p: ProbeScope,
  res: ProbeScope,
  o: MergeOpts,
): MergeSampleResult {
  const { summary: s, windows } = h.probeWindowStatuses(
    res,
    o.threshold,
    o.exhaustedThreshold,
    o.manualReset,
  );
  const [pct, win] = [s.used_percent, s.window];
  if (!h.isNum(pct) || typeof win !== "string") deferNow("pct/win");
  const rAt = typeof s.resets_at === "string" ? s.resets_at : undefined;
  const rSt =
    s.status === "exhausted" ? "exhausted" : h.quotaStatus(pct, o.threshold, o.exhaustedThreshold);
  const keep = h.keepErrorExhaustion(p, rSt, pct, win, rAt, o.now);
  const status = keep
    ? "exhausted"
    : o.manualReset && rSt === "exhausted" && s.status !== "exhausted"
      ? "low"
      : rSt;
  const fields: Rec = { status, used_percent: pct, window: win };
  const clear: string[] = [];
  if (windows.length) fields.windows = windows;
  else clear.push("windows", "observed_at");
  if (rAt !== undefined && rAt !== "") fields.resets_at = rAt;
  else clear.push("resets_at");
  lockF(fields, clear, status, rAt, keep, p.exhausted_until);
  const note = spendNote(p, res);
  if (note) fields.spend_note = note;
  else clear.push("spend_note");
  const eff = h.strOf(keep ? p.exhausted_until : rAt);
  const emits: ProbeEmit[] = [
    em(
      `${o.pid}: ${status} (${h.fmtN(pct)}% of ${win}${eff ? `, resets ${eff}` : ""})`,
      status !== "ok",
    ),
  ];
  if (windows.length > 1)
    for (const w of windows)
      emits.push(
        em(
          `  window ${h.strOf(w.window)}: ${h.strOf(w.status)} (${h.fmtN(w.used_percent as number)}% used${h.strOf(w.resets_at) ? `, resets ${h.strOf(w.resets_at)}` : ""}${h.pyT(w.informational) ? ", informational" : ""})`,
        ),
      );
  return { fields, clear, emits, tallyDelta: { [status]: 1 }, worst: wOf(o.worst, status) };
}
