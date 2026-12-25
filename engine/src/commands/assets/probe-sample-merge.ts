// Pure ports of `_merge_group_sample` and `_merge_account_sample` (orch_probe.py, #618).
// Writes and the tally become return values, so a caller can apply them under the assets lock.
import { deferNow } from "../shared/result.ts";
import {
  isLockCarrier,
  keepErrorExhaustion,
  keepUnprobedPolicies,
  modelLockedUntil,
  noticePolicyChange,
  probeWindowStatuses,
  quotaStatus,
  summarizeGroups,
  type ProbeEmit,
  type ProbeRecord,
} from "./probe-sample-helpers.ts";
import {
  matchSampleGroups,
  nameKey,
  need,
  num,
  preserveProviderLock,
  truthy,
  type Group,
  type ProbeThresholds,
  type Rec,
} from "./probe-sample-match.ts";
import { formatNumber } from "./provider-edit.ts";

export type ProbeMergeOptions = ProbeThresholds & {
  readonly cfg: Readonly<Record<string, unknown>>;
  readonly assetsPath: string;
  readonly providerId: string;
  readonly worst: number;
};
export type ProbeMergeResult = {
  fields: Rec;
  clear: string[];
  emits: ProbeEmit[];
  tallyDelta: Record<string, number>;
  worst: number;
};

/** Python f-string rendering of the scalar values these lines carry. */
const show = (v: unknown): string => {
  if (v === null || v === undefined) return "None";
  if (typeof v === "string") return v;
  return typeof v === "number" ? formatNumber(v) : deferNow("format");
};
const joined = (v: unknown): string => {
  if (!truthy(v)) return "";
  if (!Array.isArray(v)) deferNow("join");
  return (v as unknown[]).map((x) => (typeof x === "string" ? x : deferNow("join"))).join(", ");
};
const worstOf = (worst: number, status: string): number => {
  if (status === "exhausted") return Math.max(worst, 4);
  return status === "low" ? Math.max(worst, 3) : worst;
};

/** Live individual locks move to the pool listing the model, else to a one-model carrier. */
function carryLocks(
  all: readonly Group[],
  persisted: readonly Group[],
  options: ProbeMergeOptions,
) {
  const carriers: Group[] = [];
  for (const eg of all) {
    const locks = eg["exhausted_models"];
    if (!truthy(locks)) continue;
    if (typeof locks !== "object" || Array.isArray(locks)) deferNow("exhausted_models");
    for (const [mid, until] of Object.entries(locks as Rec)) {
      if (modelLockedUntil(eg, mid, options.now) === undefined) continue;
      const key = nameKey(mid);
      let target = persisted.find(
        (g) => !truthy(g["unprobed"]) && (g.models ?? []).some((m) => nameKey(m) === key),
      );
      if (target === undefined) {
        target = { name: mid, models: [mid] };
        if (eg["policy"] !== undefined) target["policy"] = eg["policy"];
        carriers.push(target);
      }
      const merged: Record<string, string | null | undefined> = {};
      for (const [k, v] of Object.entries(target.exhausted_models ?? {})) merged[k] = v;
      merged[mid] = until as string;
      target.exhausted_models = merged;
    }
  }
  return carriers;
}

function groupLine(g: ProbeRecord): string {
  const reset = truthy(g.exhausted_until) ? g.exhausted_until : g.resets_at;
  const details: string[] = [];
  if (
    g.used_percent !== null &&
    g.used_percent !== undefined &&
    g.window !== null &&
    g.window !== undefined
  )
    details.push(`${show(g.used_percent)}% of ${g.window}`);
  if (truthy(reset)) details.push(`resets ${show(reset)}`);
  const detail = details.length > 0 ? ` (${details.join(", ")})` : "";
  const status = Object.hasOwn(g, "status") ? g.status : "ok";
  return `  group ${show(g.name)}: ${show(status)}${detail} [${joined(g.models)}]`;
}

/** `exhausted_until` and the error note: kept by a surviving lock, else set or cleared by `status`. */
function settleLock(
  fields: Rec,
  clear: string[],
  provider: ProbeRecord,
  keep: boolean,
  status: string,
  resetAt: unknown,
): void {
  if (keep) fields["exhausted_until"] = provider.exhausted_until;
  else if (status === "exhausted" && truthy(resetAt)) {
    fields["exhausted_until"] = resetAt;
    clear.push("status_note", "unparsed");
  } else clear.push("exhausted_until", "status_note", "unparsed");
}

/** Copies, so the mutations Python makes to these groups never reach the caller's records. */
function copyGroups(provider: ProbeRecord): Group[] {
  if (!truthy(provider.groups)) return [];
  const groups: readonly ProbeRecord[] = provider.groups ?? [];
  if (!Array.isArray(provider.groups)) deferNow("groups");
  const all: Group[] = [];
  for (const raw of groups) {
    const item: unknown = raw;
    if (item !== null && typeof item === "object" && !Array.isArray(item)) all.push({ ...raw });
  }
  return all;
}

type Sampled = { existing: Group[]; persisted: Group[]; carriers: Group[] };

function sampleGroups(
  provider: ProbeRecord,
  result: ProbeRecord,
  options: ProbeMergeOptions,
  emits: ProbeEmit[],
): Sampled {
  const { assetsPath, providerId: pid } = options;
  const notice = (n: string, o: unknown, next: string, sources: readonly ProbeRecord[]): void =>
    noticePolicyChange(assetsPath, pid, (e) => emits.push(e), n, o, next, sources);
  const all = copyGroups(provider);
  const existing = all.filter((eg) => !isLockCarrier(eg));
  const matched = matchSampleGroups(existing, result, { ...options, policyGroups: all, notice });
  const sampled = matched.persisted;
  if (truthy(options.cfg["group"]))
    for (const eg of existing) {
      if (matched.matched.has(eg) || truthy(eg["unprobed"])) continue;
      if (!Object.hasOwn(eg, "status")) eg.status = "ok";
      sampled.push(eg);
    }
  const kept = keepUnprobedPolicies(all, sampled, notice);
  const persisted: Group[] = [...sampled, ...kept.slice(sampled.length)];
  return { existing, persisted, carriers: carryLocks(all, persisted, options) };
}

export function mergeGroupSample(
  provider: ProbeRecord,
  result: ProbeRecord,
  options: ProbeMergeOptions,
): ProbeMergeResult {
  const pid = options.providerId;
  const emits: ProbeEmit[] = [];
  const { existing, persisted, carriers } = sampleGroups(provider, result, options, emits);
  const best = summarizeGroups(persisted, options.now);
  const resetAt = truthy(best.exhausted_until) ? best.exhausted_until : best.resets_at;
  const bestStatus = Object.hasOwn(best, "status") ? (best.status as string) : "ok";
  const lock = preserveProviderLock(provider, existing, persisted, bestStatus, options);
  const st = lock.status;

  const unprobed = persisted.filter((g) => truthy(g["unprobed"]));
  const observed = persisted.filter((g) => !truthy(g["unprobed"]));
  const fields: Rec = { status: st, groups: [...observed, ...carriers, ...unprobed] };
  const clear: string[] = [];
  for (const key of ["used_percent", "window"]) {
    const v = best[key];
    if (v === null || v === undefined) clear.push(key);
    else fields[key] = v;
  }
  if (truthy(best.resets_at)) fields["resets_at"] = best.resets_at;
  else clear.push("resets_at");
  settleLock(fields, clear, provider, lock.keep, st, resetAt);

  const usable = observed.filter((g) => g.status !== "exhausted").length;
  const effective = lock.keep ? provider.exhausted_until : resetAt;
  const resetMsg = st === "exhausted" && truthy(effective) ? `, resets ${show(effective)}` : "";
  const bad = observed.filter((g) => g.status !== "ok").map((g) => show(need(g, "name")));
  const head = `${pid}: ${st} (${usable}/${observed.length} groups usable${resetMsg})`;
  emits.push({
    text: head,
    compact: st !== "ok" || bad.length > 0,
    short: bad.length > 0 ? `${head} [not ok: ${bad.join(", ")}]` : head,
  });
  for (const g of observed) emits.push({ text: groupLine(g), compact: false });
  if (truthy(result.unmatched))
    emits.push({
      text: `  note: unmatched model names kept as-is: ${joined(result.unmatched)}`,
      compact: false,
    });
  return { fields, clear, emits, tallyDelta: { [st]: 1 }, worst: worstOf(options.worst, st) };
}

function spendNote(provider: ProbeRecord, result: ProbeRecord): string {
  if (!truthy(result["spend_observed"])) return "";
  const raw = Object.hasOwn(result, "status_note") ? result["status_note"] : "";
  const note = typeof raw === "string" ? raw : truthy(raw) ? deferNow("status_note") : "";
  const day = provider["resets_day"];
  if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 31) return note;
  return `${note ? `${note}; ` : ""}monthly reset day ${day} (time unknown)`;
}

function windowLine(w: ProbeRecord): ProbeEmit {
  const reset = truthy(w.resets_at) ? `, resets ${show(w.resets_at)}` : "";
  const info = truthy(w.informational) ? ", informational" : "";
  const used = show(need(w, "used_percent"));
  return {
    text: `  window ${show(need(w, "window"))}: ${show(w.status)} (${used}% used${reset}${info})`,
    compact: false,
  };
}

export function mergeAccountSample(
  provider: ProbeRecord,
  result: ProbeRecord,
  options: ProbeMergeOptions,
): ProbeMergeResult {
  const { providerId: pid, threshold, exhaustedThreshold, manualReset, now } = options;
  const sample = probeWindowStatuses(result, threshold, exhaustedThreshold, manualReset);
  const { summary, windows } = sample;
  const pct = num(summary.used_percent);
  const win = need(summary, "window") as string | null;
  const resetAt = summary.resets_at;
  const sampledOut = summary.status === "exhausted";
  let st: string = sampledOut ? "exhausted" : quotaStatus(pct, threshold, exhaustedThreshold);
  const keep = keepErrorExhaustion(provider, st, pct, win, resetAt, now);
  if (keep) st = "exhausted";
  else if (manualReset && st === "exhausted" && !sampledOut) st = "low";

  const fields: Rec = { status: st, used_percent: pct, window: win };
  const clear: string[] = [];
  if (windows.length > 0) fields["windows"] = windows;
  else clear.push("windows", "observed_at");
  if (truthy(resetAt)) fields["resets_at"] = resetAt;
  else clear.push("resets_at");
  settleLock(fields, clear, provider, keep, st, resetAt);
  const note = spendNote(provider, result);
  if (note) fields["spend_note"] = note;
  else clear.push("spend_note");

  const effective = keep ? provider.exhausted_until : resetAt;
  const resetMsg = truthy(effective) ? `, resets ${show(effective)}` : "";
  const emits: ProbeEmit[] = [
    { text: `${pid}: ${st} (${show(pct)}% of ${show(win)}${resetMsg})`, compact: st !== "ok" },
  ];
  if (windows.length > 1) for (const w of windows) emits.push(windowLine(w));
  return { fields, clear, emits, tallyDelta: { [st]: 1 }, worst: worstOf(options.worst, st) };
}
