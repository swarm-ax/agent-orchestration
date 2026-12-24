import { isPrintableText } from "../commands/landing/forge/forge-text.ts";
import { aliasRepo } from "../commands/landing/identity.ts";
// The ledger rows the outcome join and the calibration fit read: `_compact` of
// orch_selection_history.py for those events, and the field readers of orch_outcomes.py.
import { entryRole, ledgerRefKey } from "../commands/review/report-inputs.ts";
import { deferNow } from "../commands/shared/result.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";

export type Row = Record<string, unknown>;
export type Aliases = ReadonlyMap<string, string>;

export const HANDBACK_OUTCOMES: readonly unknown[] = ["incomplete", "blocked-design"];
const OUTCOMES: readonly unknown[] = [
  "ok",
  "failed",
  "quota",
  "stall",
  "rework",
  ...HANDBACK_OUTCOMES,
];
/** Events Python keeps whole, whatever their role. */
const WHOLE: readonly unknown[] = ["select-receipt", "dispatch-check", "revert"];
/** `_FIELDS` for the other events: the keys an attempt may read from each. */
const FIELDS = new Map<unknown, string>([
  [
    "select",
    "provider model effort effective complexity risk run_id worker_run executed_model verified",
  ],
  ["complete", "outcome effective run_id provider model effort complexity risk failure_class"],
  ["escalate", "from to run_id cause"],
  ["friction", "failure_class run_id"],
  ["stalled-tick", "classification run_id"],
]);
const COMMON = ["event", "repo", "ref", "ts"];

/** `_compact` for the join's events: the row it keeps, or undefined when Python drops it. */
export function outcomeRow(row: Row): Row | undefined {
  const { event } = row;
  // Corrections rewrite the identity of earlier rows; the engine does not replay them.
  if (event === "identity-correction") return deferNow("identity corrections need Python");
  if (event === "review-round" || WHOLE.includes(event)) return row;
  const fields = FIELDS.get(event);
  if (fields === undefined) return undefined;
  // A reviewer's own completion only clears capacity, which the join does not read.
  if (entryRole(row) !== "implementer") return undefined;
  if (event === "complete" && !OUTCOMES.includes(row.outcome)) return undefined;
  if (event === "friction" && row.failure_class !== "context-cap") return undefined;
  if (event === "stalled-tick" && row.classification !== "stalled") return undefined;
  const kept = [...COMMON, ...fields.split(" ")].filter((key) => Object.hasOwn(row, key));
  return Object.fromEntries(kept.map((key) => [key, row[key]]));
}

/** `_text(row, key)`: a printable string that is not blank. */
export function text(row: Row, key: string): string | null {
  const value = row[key];
  if (typeof value !== "string" || strip(value) === "") return null;
  return isPrintableText(value) ? value : null;
}

export type Item = { repo: string; ref: string };

/** `_item`: the repository and ref an attempt belongs to. */
export function itemOf(aliases: Aliases, row: Row): Item | undefined {
  const repo = aliasRepo(text(row, "repo"), aliases);
  const ref = ledgerRefKey(row.ref);
  return repo !== null && repo !== "" && ref !== null ? { repo, ref } : undefined;
}

const stampShape = pythonRegex(
  String.raw`^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,6})?)?(?:[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?\Z`,
);
const digit = pythonRegex(String.raw`\d`);

/** The clock of a shaped stamp in microseconds past the epoch, or undefined out of range. */
function microseconds(value: string): number | undefined {
  const zoned = value.length > 10 && "+-".includes(value.at(-6) ?? "");
  const local = zoned ? value.slice(0, -6) : value;
  const [clock = "", fraction = ""] = local.split(".");
  const at = (from: number, size = 2): number => Number(clock.slice(from, from + size) || "0");
  const fields = [at(0, 4), at(5), at(8), at(11), at(14), at(17)] as const;
  const [year, month, day, hour, minute, second] = fields;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  const kept = date.toISOString().slice(0, 19);
  if (year < 1 || kept !== `${clock}${"0000-00-00T00:00:00".slice(clock.length)}`.replace(" ", "T"))
    return undefined;
  const offset = zoned ? Number(value.slice(-5, -3)) * 60 + Number(value.slice(-2)) : 0;
  const sign = value.at(-6) === "-" ? -1 : 1;
  const shifted = date.getTime() - (zoned ? sign * offset * 60_000 : 0);
  return shifted * 1000 + Number(fraction.padEnd(6, "0"));
}

/** `_ts`: a row's instant in microseconds, UTC when it names no offset. */
export function stampOf(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return deferNow("a timestamp is not text");
  const iso = value.replaceAll("Z", "+00:00");
  if (stampShape.test(iso)) return microseconds(iso);
  return digit.test(iso) ? deferNow("a timestamp has an unusual form") : undefined;
}
