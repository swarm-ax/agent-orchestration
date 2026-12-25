// Pure ports of `_match_sample_groups` and `_preserve_provider_lock` (orch_probe.py, #618).
import { norm } from "../../reviewer-selection/text.ts";
import { deferNow } from "../shared/result.ts";
import {
  groupModelNames,
  isErrorExhaustion,
  keepErrorExhaustion,
  parseMs,
  policyOnlyGroup,
  probeWindowStatuses,
  quotaStatus,
  restrictivePolicy,
  scopeRecoveredInProbe,
  type PolicyNoticeFn,
  type ProbeNow,
  type ProbeRecord,
} from "./probe-sample-helpers.ts";

export type Rec = Record<string, unknown>;
/** A group record this merge owns and may mutate, laid out like `ProbeRecord`. */
export type Group = { -readonly [K in keyof ProbeRecord]: ProbeRecord[K] };
export type ProbeThresholds = {
  readonly threshold: number;
  readonly exhaustedThreshold: number;
  readonly manualReset: boolean;
  readonly now: ProbeNow;
};
export type MatchOptions = ProbeThresholds & {
  readonly policyGroups?: readonly ProbeRecord[];
  readonly notice?: PolicyNoticeFn;
};

/** Python truthiness for YAML/JSON values. */
export const truthy = (v: unknown): boolean => {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === "object") return Object.keys(v).length > 0;
  return Boolean(v);
};
export const nameKey = (v: unknown): string => {
  if (v === null || v === undefined) return "none";
  return typeof v === "string" ? norm(v) : deferNow("norm");
};
export const need = (o: ProbeRecord, k: string): unknown =>
  o[k] === undefined ? deferNow(`missing ${k}`) : o[k];
export const num = (v: unknown): number => (typeof v === "number" ? v : deferNow("number"));
const sampledGroups = (result: ProbeRecord): readonly ProbeRecord[] => {
  const groups: unknown = need(result, "groups");
  if (!Array.isArray(groups)) deferNow("groups");
  return result.groups ?? [];
};

/** The group of the last probe that this sample continues: same name, else an unclaimed shared model. */
function findPrevious(
  groupName: string,
  models: readonly string[],
  existing: readonly ProbeRecord[],
  byModel: ReadonlyMap<string, ProbeRecord>,
  matched: ReadonlySet<ProbeRecord>,
): ProbeRecord | undefined {
  const key = nameKey(groupName);
  const named = existing.find((eg) => !truthy(eg["unprobed"]) && nameKey(eg.name) === key);
  if (named !== undefined) return named;
  for (const m of models) {
    const candidate = byModel.get(nameKey(m));
    if (candidate !== undefined && !matched.has(candidate)) return candidate;
  }
  return undefined;
}

function applyPolicy(
  entry: Group,
  prev: ProbeRecord | undefined,
  models: readonly string[],
  existing: readonly ProbeRecord[],
  options: MatchOptions,
): void {
  const modelKeys = new Set(models.map(nameKey));
  const overlaps = (options.policyGroups ?? existing).filter(
    (old) =>
      old["policy"] !== undefined && groupModelNames(old).some((m) => modelKeys.has(nameKey(m))),
  );
  if (prev !== undefined && prev["policy"] !== undefined && !overlaps.includes(prev))
    overlaps.push(prev);
  if (overlaps.length === 0) return;
  const policy = restrictivePolicy(overlaps.map((old) => old["policy"]));
  entry["policy"] = policy;
  const prior: ProbeRecord = prev === undefined || policyOnlyGroup(prev) ? {} : prev;
  const before = prior["policy"] === undefined ? "normal" : prior["policy"];
  options.notice?.(entry.name as string, before, policy, overlaps);
}

function sampleEntry(
  g: ProbeRecord,
  prev: ProbeRecord | undefined,
  models: readonly string[] | null,
  existing: readonly ProbeRecord[],
  options: MatchOptions,
): Group {
  const { threshold, exhaustedThreshold, manualReset, now } = options;
  const { summary, windows } = probeWindowStatuses(g, threshold, exhaustedThreshold, manualReset);
  const pct = num(summary.used_percent);
  const win = need(summary, "window") as string | null;
  const reset = summary.resets_at;
  let status: string = quotaStatus(pct, threshold, exhaustedThreshold);
  const keep = prev !== undefined && keepErrorExhaustion(prev, status, pct, win, reset, now);
  if (keep) status = "exhausted";
  else if (manualReset && status === "exhausted") status = "low";
  const entry: Group = {
    name: need(g, "name") as string,
    models: models as readonly string[],
    status,
    used_percent: pct,
    window: win,
  };
  applyPolicy(entry, prev, models ?? [], existing, options);
  if (windows.length > 0) entry.windows = windows;
  if (truthy(reset)) entry.resets_at = reset as string;
  if (keep) {
    entry.exhausted_until = prev.exhausted_until as string;
    if (truthy(prev["status_note"])) entry["status_note"] = prev["status_note"] as string;
    if (truthy(prev["unparsed"])) entry["unparsed"] = true;
  }
  return entry;
}

export function matchSampleGroups(
  existing: readonly ProbeRecord[],
  result: ProbeRecord,
  options: MatchOptions,
): { matched: Set<ProbeRecord>; persisted: Group[] } {
  const byModel = new Map<string, ProbeRecord>();
  for (const eg of existing) for (const m of eg.models ?? []) byModel.set(nameKey(m), eg);
  const matched = new Set<ProbeRecord>();
  const persisted: Group[] = [];
  for (const g of sampledGroups(result)) {
    const models = need(g, "models") as readonly string[] | null;
    const groupName = need(g, "name") as string;
    const prev = findPrevious(groupName, models ?? [], existing, byModel, matched);
    if (prev !== undefined) matched.add(prev);
    persisted.push(sampleEntry(g, prev, models, existing, options));
  }
  return { matched, persisted };
}

export function preserveProviderLock(
  provider: ProbeRecord,
  existingGroups: readonly ProbeRecord[],
  persistedGroups: readonly ProbeRecord[],
  status: string,
  options: Pick<ProbeThresholds, "manualReset" | "exhaustedThreshold" | "now">,
): { keep: boolean; status: string } {
  const { manualReset, exhaustedThreshold, now } = options;
  const existing = existingGroups.filter((g) => !truthy(g["unprobed"]));
  const persisted = persistedGroups.filter((g) => !truthy(g["unprobed"]));
  if (!isErrorExhaustion(provider)) return { keep: false, status };
  const until = parseMs(provider.exhausted_until, now);
  if (until === undefined || until <= now.ms) return { keep: false, status };
  const previous = new Map<string, ProbeRecord>();
  for (const eg of existing) if (truthy(eg.name)) previous.set(nameKey(eg.name), eg);
  const allZero = persisted.every(
    (g) =>
      g.status !== "exhausted" &&
      (g.window === "reset" ||
        (g.used_percent !== null && g.used_percent !== undefined && num(g.used_percent) === 0)),
  );
  const recovered = (g: ProbeRecord): boolean => {
    const prev = previous.get(nameKey(need(g, "name")));
    const pct = g.used_percent;
    if (prev === undefined || g.status === "exhausted" || pct === null || pct === undefined)
      return false;
    if (manualReset && num(pct) >= exhaustedThreshold) return false;
    // A group locked without usage data that the probe now shows usable has recovered.
    if (prev.used_percent === null || prev.used_percent === undefined)
      return prev.status === "exhausted";
    return (
      truthy(prev.used_percent) &&
      num(prev.used_percent) > 0 &&
      scopeRecoveredInProbe(prev, g.status ?? "ok", num(pct), g.window, g.resets_at, now)
    );
  };
  if (allZero || persisted.some(recovered)) return { keep: false, status };
  return { keep: true, status: "exhausted" };
}
