import { deferNow } from "./commands/shared/result.ts";
import { strip } from "./core/yaml.ts";
import { pythonRegex } from "./parity/regex.ts";
import { parseInstant } from "./supervision/text.ts";

// The ledger writers use this extended ISO family. Python also accepts week dates, basic dates
// and several other time and offset forms, so a date-shaped value outside the subset defers.
const ledgerDate = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ]([0-9]{2}):[0-9]{2}:[0-9]{2}(?:[.,][0-9]+)?(?:[Zz]|[+-][0-9]{2}:[0-9]{2})?)?\Z`,
);
const dateStart = pythonRegex(String.raw`^[0-9]{4}`);

export function recordedAt(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const text = strip(value);
  if (!dateStart.test(text) || text.startsWith("0000")) return undefined;
  const form = ledgerDate.exec(text);
  if (form === null) return deferNow("ledger timestamp needs Python");
  if (Number(form[1]) >= 24) return undefined;
  const time = parseInstant(text.endsWith("z") ? text.slice(0, -1) + "Z" : text);
  if (time === undefined) return undefined;
  if (!Number.isSafeInteger(time.micros))
    return deferNow("ledger timestamp needs Python precision");
  return Math.trunc((time.micros / 1_000_000) * 1000);
}
