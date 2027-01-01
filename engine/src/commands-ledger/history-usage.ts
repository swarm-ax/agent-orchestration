// The usage summary from orch_ledger_reports._usage_history and orch_usage_reports.report.
// Streams row by row without retaining raw ledger rows or metric strings in memory.
import { entriesOf, type Row } from "../host/ledger.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { text, type Flags } from "./argv.ts";
import { MODEL, formatGeneral, needsTierActionCheck } from "./history-shared.ts";
import { deferNow, handled, refuse, type LedgerCommandResult } from "./types.ts";

const MODELS = ["input_tokens", "output_tokens", "usd"];
const FIELDS = [
  ...MODELS.slice(0, 2),
  "cached_input_tokens",
  "cache_write_input_tokens",
  "duration_ms",
  "context_input_tokens",
  "context_cached_input_tokens",
  "context_window",
  "usd",
];

// Sentinel stored in Float64Array slots when a parsed numeric metric exceeds MAX_SAFE_INTEGER.
// Missing/invalid/negative values are stored as NaN, so -1 cannot collide with any valid value.
const LARGE_METRIC = -1;

type FieldAcc = {
  observed: number;
  estimated: number;
  known: number;
  total: number;
  fractional: boolean;
  large: boolean;
};

type Prov = 0 | 1 | 2;
type TierFlag = 0 | 1 | 2;
type Group = { count: number; fields: FieldAcc[] };

// Flat column-oriented ring buffer so --last allocates no objects per row.
type UsageRing = {
  limit: number;
  width: number;
  cap: number;
  size: number;
  head: number;
  provs: Uint8Array;
  vals: Float64Array;
  tiers: Uint8Array;
  models: string[] | undefined;
};

const emptyAcc = (): FieldAcc => ({
  observed: 0,
  estimated: 0,
  known: 0,
  total: 0,
  fractional: false,
  large: false,
});

const createRing = (limit: number, width: number, byModel: boolean): UsageRing => {
  const cap = Math.min(limit, 64);
  return {
    limit,
    width,
    cap,
    size: 0,
    head: 0,
    provs: new Uint8Array(cap * width),
    vals: new Float64Array(cap * width),
    tiers: new Uint8Array(cap),
    models: byModel ? [] : undefined,
  };
};

function growRing(ring: UsageRing): void {
  const cap = Math.min(ring.limit, ring.cap * 2);
  const provs = new Uint8Array(cap * ring.width);
  provs.set(ring.provs);
  const vals = new Float64Array(cap * ring.width);
  vals.set(ring.vals);
  const tiers = new Uint8Array(cap);
  tiers.set(ring.tiers);
  ring.cap = cap;
  ring.provs = provs;
  ring.vals = vals;
  ring.tiers = tiers;
}

const mapping = (value: unknown): Row =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : {};

function parseAmount(raw: unknown, usd: boolean): number {
  const value = usd ? (mapping(raw)["\0float"] ?? raw) : raw;
  if (typeof value !== "number" || value < 0) return Number.NaN;
  if (value > Number.MAX_SAFE_INTEGER) return LARGE_METRIC;
  return value;
}

const provenance = (field: Row): Prov =>
  field.provenance === "observed" ? 1 : field.provenance === "estimated" ? 2 : 0;

function addMetric(acc: FieldAcc, prov: number, value: number, hide: boolean): void {
  if (prov === 1) acc.observed++;
  if (prov === 2) acc.estimated++;
  if (Number.isNaN(value)) return;
  if (value === LARGE_METRIC) {
    acc.large = true;
    return;
  }
  acc.known++;
  if (!hide) {
    acc.total += value;
    acc.fractional ||= !Number.isInteger(value);
  }
}

function mean(total: number, count: number, fractional: boolean): string {
  if (total > Number.MAX_SAFE_INTEGER) deferNow("large metric sum");
  const average = total / count;
  const rendered = formatGeneral(average);
  if (fractional && count > 1) {
    // CPython versions use either naive or compensated float sums. Round the whole error
    // interval to one answer, accounting for every addition and the final division.
    const error = total * Number.EPSILON * (count + 2);
    if (
      formatGeneral(Math.max(0, total - error) / count) !== rendered ||
      formatGeneral((total + error) / count) !== rendered
    )
      deferNow("metric differs between Python sum versions");
  }
  return rendered;
}

function formatAcc(acc: FieldAcc, hide: boolean): string {
  if (acc.large) deferNow("large metric needs Python");
  return !hide && acc.known !== 0 ? `mean ${mean(acc.total, acc.known, acc.fractional)}` : "";
}

function formatByMetric(accs: readonly FieldAcc[], count: number, hide: boolean): string[] {
  return FIELDS.map((key, index) => {
    const acc = accs[index] ?? emptyAcc();
    const unknown = count - acc.observed - acc.estimated;
    return [
      `${key}: ${acc.observed} observed, ${acc.estimated} estimated, ${unknown} unknown`,
      formatAcc(acc, hide),
    ]
      .filter(Boolean)
      .join("; ");
  });
}

function formatByModel(groups: ReadonlyMap<string, Group>, hide: boolean): string[] {
  const models = [...groups.keys()].filter((name) => name !== "").sort();
  if (groups.has("")) models.push("");
  return models.map((name) => {
    const group = groups.get(name);
    const total = group?.count ?? 0;
    const parts = MODELS.map((key, index) => {
      const acc = group?.fields[index] ?? emptyAcc();
      return [`${key} ${acc.known}/${total} known`, formatAcc(acc, hide)]
        .filter(Boolean)
        .join(", ");
    });
    return [`${name || "unknown model"}: ${total} run(s)`, ...parts].join("; ");
  });
}

const modelName = (row: Row): string =>
  typeof row.model === "string" && MODEL.test(row.model) ? row.model : "";

const rowTier = (row: Row): TierFlag => {
  if (!Object.hasOwn(row, "service_tier")) return 0;
  return needsTierActionCheck(row) ? 2 : 1;
};

const matchesFilter = (row: Row, role: string, ref: string): boolean => {
  if (row.event !== "usage" || (role !== "" && row.role !== role)) return false;
  return ref === "" || (typeof row.ref === "string" && cleanRef(row.ref) === ref);
};

function targetFields(
  byModel: boolean,
  metricAccs: FieldAcc[],
  groups: Map<string, Group>,
  name: string,
): FieldAcc[] {
  if (!byModel) return metricAccs;
  let group = groups.get(name);
  if (group === undefined) {
    group = { count: 0, fields: MODELS.map(() => emptyAcc()) };
    groups.set(name, group);
  }
  group.count++;
  return group.fields;
}

function addRawFields(keys: readonly string[], usage: Row, fields: FieldAcc[], hide: boolean) {
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] ?? "";
    const acc = fields[i];
    if (acc === undefined) continue;
    const field = mapping(usage[key]);
    addMetric(acc, provenance(field), parseAmount(field.value, key === "usd"), hide);
  }
}

function pushRing(
  ring: UsageRing,
  keys: readonly string[],
  usage: Row,
  name: string,
  tier: TierFlag,
): void {
  let slot: number;
  if (ring.size < ring.limit) {
    if (ring.size === ring.cap) growRing(ring);
    slot = ring.size++;
  } else {
    slot = ring.head;
    ring.head = (ring.head + 1) % ring.limit;
  }
  ring.tiers[slot] = tier;
  if (ring.models !== undefined) ring.models[slot] = name;
  const base = slot * ring.width;
  for (let i = 0; i < ring.width; i++) {
    const key = keys[i] ?? "";
    const field = mapping(usage[key]);
    ring.provs[base + i] = provenance(field);
    ring.vals[base + i] = parseAmount(field.value, key === "usd");
  }
}

function checkSurvivingTiers(maxTier: TierFlag, checkTiers: () => void): void {
  if (maxTier === 0) return;
  checkTiers();
  if (maxTier === 2) deferNow("service tier needs Python");
}

function applyRing(
  ring: UsageRing,
  byModel: boolean,
  metricAccs: FieldAcc[],
  groups: Map<string, Group>,
  hide: boolean,
  checkTiers: () => void,
): void {
  let maxTier: TierFlag = 0;
  for (let i = 0; i < ring.size; i++) {
    const tier = (ring.tiers[i] ?? 0) as TierFlag;
    if (tier > maxTier) maxTier = tier;
  }
  checkSurvivingTiers(maxTier, checkTiers);
  const start = ring.size === ring.limit ? ring.head : 0;
  for (let n = 0; n < ring.size; n++) {
    const slot = (start + n) % ring.size;
    const name = ring.models?.[slot] ?? "";
    const fields = targetFields(byModel, metricAccs, groups, name);
    const base = slot * ring.width;
    for (let i = 0; i < ring.width; i++) {
      const acc = fields[i];
      if (acc !== undefined)
        addMetric(acc, ring.provs[base + i] ?? 0, ring.vals[base + i] ?? Number.NaN, hide);
    }
  }
}

function scanUsage(
  folder: string,
  role: string,
  ref: string,
  last: number | undefined,
  byModel: boolean,
  hide: boolean,
  checkTiers: () => void,
) {
  const keys = byModel ? MODELS : FIELDS;
  const metricAccs = byModel ? [] : FIELDS.map(() => emptyAcc());
  const groups = new Map<string, Group>();
  const ring = last === undefined ? undefined : createRing(last, keys.length, byModel);
  let count = 0;
  let maxTier: TierFlag = 0;

  for (const [, row] of entriesOf(folder, undefined, true)) {
    if (row.event === "runtime-evidence") deferNow("runtime evidence needs Python");
    if (!matchesFilter(row, role, ref)) continue;
    const usage = mapping(row.usage);
    const name = byModel ? modelName(row) : "";
    const tier = rowTier(row);
    if (ring === undefined) {
      count++;
      if (tier > maxTier) maxTier = tier;
      addRawFields(keys, usage, targetFields(byModel, metricAccs, groups, name), hide);
    } else pushRing(ring, keys, usage, name, tier);
  }

  if (ring === undefined) {
    if (count > 0) checkSurvivingTiers(maxTier, checkTiers);
  } else {
    count = ring.size;
    if (count > 0) applyRing(ring, byModel, metricAccs, groups, hide, checkTiers);
  }

  return { count, metricAccs, groups };
}

export function usageView(
  flags: Flags,
  folder: string,
  checkTiers: () => void = () => {},
): LedgerCommandResult {
  const by = text(flags, "--by");
  const last = flags.has("--last") ? Number(text(flags, "--last")) : undefined;
  if ((by !== "" && by !== "model") || last === 0)
    refuse("use a positive --last and use --by model only with history --usage");
  const byModel = by === "model";
  const hide = flags.has("--hide-amounts");
  const { count, metricAccs, groups } = scanUsage(
    folder,
    text(flags, "--role"),
    text(flags, "--ref"),
    last,
    byModel,
    hide,
    checkTiers,
  );
  if (count === 0) return handled(0, ["ok: no matching usage rows"]);
  const lines = byModel ? formatByModel(groups, hide) : formatByMetric(metricAccs, count, hide);
  const shown =
    flags.has("--full") || lines.length <= 10
      ? lines
      : [...lines.slice(0, 10), `… ${lines.length - 10} more (rerun with --full)`];
  return handled(0, [...shown, `ok: ${count} usage row(s)`]);
}
