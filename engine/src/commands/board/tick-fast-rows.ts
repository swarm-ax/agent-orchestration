import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { flagStamp } from "../ledger/clock.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { isAscii } from "../review/report-text.ts";
import { deferNow } from "../selection/types.ts";

export const UNMODELLED = "tier runs need Python";
const STAMP = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})\Z`,
);
const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
export const FRACTION = pythonRegex(String.raw`\.([0-9]{1,6})(?=Z|[+-])`);

export type Row = Record<string, unknown>;
type Run = { at: number; row: Row; thread: string; tier: string };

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

function instant(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !STAMP.test(value)) return deferNow(UNMODELLED);
  const fraction = FRACTION.exec(value)?.[1] ?? "";
  const whole = Date.parse(flagStamp(value.replace(FRACTION, "")));
  const at = whole * 1000 + Number(fraction.padEnd(6, "0"));
  return Number.isSafeInteger(at) ? at : deferNow(UNMODELLED);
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
      instant(row.observed_at) ??
      instant(row.tier_observed_at) ??
      instant(row.ts) ??
      instant(now) ??
      0;
    const seen = latest.get(thread);
    if (seen === undefined || at >= seen.at) latest.set(thread, { at, row, thread, tier });
  }
  return latest.values();
}
