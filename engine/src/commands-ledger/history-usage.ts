// The usage summary from orch_ledger_reports._usage_history and orch_usage_reports.report.
import {
  applyTierEntry,
  classifyTierUsage,
  createFastTierState,
  recordTierFriction,
  resolveFastTierNotes,
  type FastTierState,
  type TierCheckContext,
} from "../commands/ledger/history-fast-tiers.ts";
import { entriesOf, retention, type Row } from "../host/ledger.ts";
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

const mapping = (value: unknown): Row =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : {};

function usageRows(
  folder: string,
  role: string,
  ref: string,
  last: number | undefined,
  tiers: FastTierState,
): Row[] {
  const rows: Row[] = [];
  const lengths: number[] = [];
  const keep = retention();
  let oldest = 0;
  for (const [, row, chars] of entriesOf(folder, undefined, true)) {
    if (row.event === "runtime-evidence") deferNow("runtime evidence needs Python");
    recordTierFriction(row, tiers);
    if (row.event !== "usage" || (role !== "" && row.role !== role)) continue;
    if (ref !== "" && (typeof row.ref !== "string" || cleanRef(row.ref) !== ref)) continue;
    if (last === undefined || rows.length < last) {
      keep(chars);
      rows.push(row);
      lengths.push(chars);
    } else {
      keep(chars - (lengths[oldest] ?? 0));
      rows[oldest] = row;
      lengths[oldest] = chars;
      oldest = (oldest + 1) % last;
    }
  }
  return oldest === 0 ? rows : rows.slice(oldest).concat(rows.slice(0, oldest));
}

function amount(raw: unknown, usd: boolean): number | undefined {
  const value = usd ? (mapping(raw)["\0float"] ?? raw) : raw;
  if (typeof value !== "number" || value < 0) return undefined;
  if (value > Number.MAX_SAFE_INTEGER) deferNow("large metric needs Python");
  return value;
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

function fieldSummary(rows: readonly Row[], key: string, hide: boolean) {
  let observed = 0;
  let estimated = 0;
  let known = 0;
  let total = 0;
  let fractional = false;
  for (const usage of rows) {
    const field = mapping(usage[key]);
    if (field.provenance === "observed") observed++;
    if (field.provenance === "estimated") estimated++;
    const value = amount(field.value, key === "usd");
    if (value === undefined) continue;
    known++;
    if (!hide) {
      total += value;
      fractional ||= !Number.isInteger(value);
    }
  }
  const average = !hide && known !== 0 ? `mean ${mean(total, known, fractional)}` : "";
  return { observed, estimated, known, average };
}

function byMetric(rows: readonly Row[], hide: boolean): string[] {
  return FIELDS.map((key) => {
    const { observed, estimated, average } = fieldSummary(rows, key, hide);
    const unknown = rows.length - observed - estimated;
    return [`${key}: ${observed} observed, ${estimated} estimated, ${unknown} unknown`, average]
      .filter(Boolean)
      .join("; ");
  });
}

function byModel(rows: readonly Row[], hide: boolean): string[] {
  const groups = new Map<string, Row[]>();
  for (const { model, usage } of rows) {
    const name = typeof model === "string" && MODEL.test(model) ? model : "";
    const group = groups.get(name);
    if (group === undefined) groups.set(name, [mapping(usage)]);
    else group.push(mapping(usage));
  }
  const models = [...groups.keys()].filter((name) => name !== "").sort();
  if (groups.has("")) models.push("");
  return models.map((name) => {
    const usages = groups.get(name) ?? [];
    const parts = MODEL_FIELDS.map((key) => {
      const { known, average } = fieldSummary(usages, key, hide);
      return [`${key} ${known}/${usages.length} known`, average].filter(Boolean).join(", ");
    });
    return [`${name || "unknown model"}: ${usages.length} run(s)`, ...parts].join("; ");
  });
}

export function usageView(
  flags: Flags,
  folder: string,
  tierContext: TierCheckContext = { checkTiers: () => {} },
): LedgerCommandResult {
  const by = text(flags, "--by");
  const last = flags.has("--last") ? Number(text(flags, "--last")) : undefined;
  if ((by !== "" && by !== "model") || last === 0)
    refuse("use a positive --last and use --by model only with history --usage");
  const tiers = createFastTierState();
  const rows = usageRows(folder, text(flags, "--role"), text(flags, "--ref"), last, tiers);
  if (rows.length === 0) return handled(0, ["ok: no matching usage rows"]);
  const hide = flags.has("--hide-amounts");
  const lines =
    by === "model"
      ? byModel(rows, hide)
      : byMetric(
          rows.map((r) => mapping(r.usage)),
          hide,
        );
  const shown =
    flags.has("--full") || lines.length <= 10
      ? lines
      : [...lines.slice(0, 10), `… ${lines.length - 10} more (rerun with --full)`];
  const tail = `ok: ${rows.length} usage row(s)`;
  // Resolve fast-tier notes (and `tryLockDb`) strictly after all metric formatting succeeds.
  for (const row of rows) applyTierEntry(classifyTierUsage(row), tiers);
  const tierNotes = resolveFastTierNotes(tierContext, tiers);
  return handled(0, [...tierNotes, ...shown, tail]);
}
