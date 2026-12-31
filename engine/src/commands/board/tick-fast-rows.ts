import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { timestamp, utcTimestamp } from "../prod-check/time.ts";
import { isAscii } from "../review/report-text.ts";
import { deferNow } from "../selection/types.ts";

export const UNMODELLED = "tier runs need Python";
const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
export const FRACTION = pythonRegex(String.raw`\.([0-9]{1,6})(?=Z|[+-])`);

export type Row = Record<string, unknown>;
type Run = { at: bigint; row: Row; thread: string; tier: string };

export function* rows(ledger: string, word: string): Generator<Row> {
  for (const { text } of ledgerLines(ledger, { stable: true })) {
    if (!text.includes(word) && !text.includes("\\u")) continue;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      deferNow(UNMODELLED);
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) yield value as Row;
  }
}

const observed = (value: unknown): bigint | undefined =>
  typeof value === "string" ? timestamp(value)?.micros : undefined;

function recorded(ts: unknown): bigint | undefined {
  if (typeof ts === "number" && ts >= 1e7) deferNow(UNMODELLED);
  return typeof ts === "string" ? utcTimestamp(ts)?.micros : undefined;
}

export function latestRuns(
  ledger: string,
  active: ReadonlySet<string>,
  now: string,
): Iterable<Run> {
  const latest = new Map<string, Run>();
  for (const row of rows(ledger, "service_tier")) {
    const { event, tier_thread: thread, service_tier: tier } = row;
    if (event !== "usage" || typeof thread !== "string" || !active.has(thread)) continue;
    if (typeof tier !== "string" || strip(tier) === "") continue;
    if (!RUN_ID.test(thread) || !isAscii(tier)) deferNow(UNMODELLED);
    const at =
      observed(row.observed_at) ??
      observed(row.tier_observed_at) ??
      recorded(row.ts) ??
      observed(now) ??
      0n;
    const seen = latest.get(thread);
    if (seen === undefined || at >= seen.at) latest.set(thread, { at, row, thread, tier });
  }
  return latest.values();
}
