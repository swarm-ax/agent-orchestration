// The usage summary from orch_ledger_reports._usage_history and orch_usage_reports.report.
// Streams row by row without retaining raw ledger rows in memory.
import {
  createFastTierState,
  hasTierProvider,
  isFastTierUsageRow,
  recordTierFriction,
  recordTierUsage,
  resolveFastTierNotes,
  type TierCheckContext,
} from "../commands/ledger/history-fast-tiers.ts";
import { entriesOf, type Row } from "../host/ledger.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { text, type Flags } from "./argv.ts";
import { MODEL, formatGeneral } from "./history-shared.ts";
import { deferNow, handled, refuse, type LedgerCommandResult } from "./types.ts";

const MODEL_FIELDS = ["input_tokens", "output_tokens", "usd"];
const FIELDS = [
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "duration_ms",
  "context_input_tokens",
  "context_cached_input_tokens",
  "context_window",
  "usd",
];

type FieldAcc = {
  observed: number;
  estimated: number;
  known: number;
  total: number;
  fractional: boolean;
};

type CompactUsage = {
  model: string;
  fields: { prov: 0 | 1 | 2; value: number | undefined }[];
  tiered: boolean;
  fastThread: string | undefined;
};

type Group = { count: number; fields: FieldAcc[] };

const emptyAcc = (): FieldAcc => ({
  observed: 0,
  estimated: 0,
  known: 0,
  total: 0,
  fractional: false,
});

const mapping = (value: unknown): Row =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : {};

function amount(raw: unknown, usd: boolean): number | undefined {
  const value = usd ? (mapping(raw)["\0float"] ?? raw) : raw;
  if (typeof value !== "number" || value < 0) return undefined;
  if (value > Number.MAX_SAFE_INTEGER) deferNow("large metric needs Python");
  return value;
}

function addMetric(acc: FieldAcc, prov: 0 | 1 | 2, value: number | undefined, hide: boolean): void {
  if (prov === 1) acc.observed++;
  if (prov === 2) acc.estimated++;
  if (value === undefined) return;
  acc.known++;
  if (!hide) {
    acc.total += value;
    acc.fractional ||= !Number.isInteger(value);
  }
}

function extractField(raw: unknown, usd: boolean): { prov: 0 | 1 | 2; value: number | undefined } {
  const field = mapping(raw);
  const prov = field.provenance === "observed" ? 1 : field.provenance === "estimated" ? 2 : 0;
  return { prov, value: amount(field.value, usd) };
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

const formatAcc = (acc: FieldAcc, hide: boolean): string =>
  !hide && acc.known !== 0 ? `mean ${mean(acc.total, acc.known, acc.fractional)}` : "";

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
    const parts = MODEL_FIELDS.map((key, index) => {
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
    group = { count: 0, fields: MODEL_FIELDS.map(() => emptyAcc()) };
    groups.set(name, group);
  }
  group.count++;
  return group.fields;
}

function addRawFields(
  keys: readonly string[],
  usage: Row,
  fields: FieldAcc[],
  hide: boolean,
): void {
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] ?? "";
    const extracted = extractField(usage[key], key === "usd");
    const acc = fields[i];
    if (acc !== undefined) addMetric(acc, extracted.prov, extracted.value, hide);
  }
}

function makeCompact(keys: readonly string[], row: Row, usage: Row, model: string): CompactUsage {
  const isFast = isFastTierUsageRow(row) && hasTierProvider(row);
  return {
    model,
    fields: keys.map((key) => extractField(usage[key], key === "usd")),
    tiered: Object.hasOwn(row, "service_tier"),
    fastThread: isFast ? (row.tier_thread as string) : undefined,
  };
}

function applyOrdered(
  ordered: readonly CompactUsage[],
  byModel: boolean,
  metricAccs: FieldAcc[],
  groups: Map<string, Group>,
  tierState: ReturnType<typeof createFastTierState>,
  hide: boolean,
): void {
  for (const entry of ordered) {
    if (entry.tiered) tierState.tiered = true;
    if (entry.fastThread !== undefined) tierState.fastThreads.push(entry.fastThread);
    const fields = targetFields(byModel, metricAccs, groups, entry.model);
    for (let i = 0; i < entry.fields.length; i++) {
      const field = entry.fields[i];
      const acc = fields[i];
      if (acc !== undefined && field !== undefined) addMetric(acc, field.prov, field.value, hide);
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
) {
  const keys = byModel ? MODEL_FIELDS : FIELDS;
  const metricAccs = byModel ? [] : FIELDS.map(() => emptyAcc());
  const groups = new Map<string, Group>();
  const tierState = createFastTierState();
  const ring: CompactUsage[] = [];
  let oldest = 0;
  let count = 0;

  for (const [, row] of entriesOf(folder, undefined, true)) {
    if (row.event === "runtime-evidence") deferNow("runtime evidence needs Python");
    if (row.event === "friction") {
      recordTierFriction(row, tierState);
      continue;
    }
    if (!matchesFilter(row, role, ref)) continue;
    const usage = mapping(row.usage);
    const name = byModel ? modelName(row) : "";
    if (last === undefined) {
      count++;
      recordTierUsage(row, tierState);
      addRawFields(keys, usage, targetFields(byModel, metricAccs, groups, name), hide);
      continue;
    }
    const compact = makeCompact(keys, row, usage, name);
    if (ring.length < last) ring.push(compact);
    else {
      ring[oldest] = compact;
      oldest = (oldest + 1) % last;
    }
  }

  if (last !== undefined) {
    const ordered = oldest === 0 ? ring : ring.slice(oldest).concat(ring.slice(0, oldest));
    count = ordered.length;
    applyOrdered(ordered, byModel, metricAccs, groups, tierState, hide);
  }

  return { count, metricAccs, groups, tierState };
}

export function usageView(
  flags: Flags,
  folder: string,
  tiers: TierCheckContext | (() => void) = () => {},
): LedgerCommandResult {
  const by = text(flags, "--by");
  const last = flags.has("--last") ? Number(text(flags, "--last")) : undefined;
  if ((by !== "" && by !== "model") || last === 0)
    refuse("use a positive --last and use --by model only with history --usage");
  const byModel = by === "model";
  const hide = flags.has("--hide-amounts");
  const { count, metricAccs, groups, tierState } = scanUsage(
    folder,
    text(flags, "--role"),
    text(flags, "--ref"),
    last,
    byModel,
    hide,
  );
  if (count === 0) return handled(0, ["ok: no matching usage rows"]);
  const context: TierCheckContext = typeof tiers === "function" ? { checkTiers: tiers } : tiers;
  const notes = resolveFastTierNotes(context, tierState);
  const lines = byModel ? formatByModel(groups, hide) : formatByMetric(metricAccs, count, hide);
  const shown =
    flags.has("--full") || lines.length <= 10
      ? lines
      : [...lines.slice(0, 10), `… ${lines.length - 10} more (rerun with --full)`];
  return handled(0, [...notes, ...shown, `ok: ${count} usage row(s)`]);
}
