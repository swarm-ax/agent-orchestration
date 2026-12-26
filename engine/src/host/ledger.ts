// The ledger facet of the host layer: the rows of the archives and the active file, in file order.
// Read only.
import { join } from "node:path";

import { ledgerLines, type ReadRequest } from "../commands/ledger/reader.ts";
import { parseJson } from "../commands/selection/io.ts";
import { deferNow } from "../commands/shared/result.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { strip as pyStrip } from "../core/yaml.ts";

export type Row = Record<string, unknown>;

/** The most ledger text, in characters, a reader keeps at once; beyond it the answer is Python's. */
export const RETAINED = 64 * 1024 * 1024;

/** Counts what a reader keeps from the ledger; a negative count gives it back. */
export function retention(): (chars: number) => void {
  let held = 0;
  return (chars) => {
    held += chars;
    if (held > RETAINED) deferNow("ledger keeps too much in memory");
  };
}

/** Python's integer limit: a longer line takes the whole reader, which refuses what Python does. */
const INT_DIGITS = 4300;

/**
 * Whether `line` is a sound object the caller drops, told by `JSON.parse` alone: most of a ledger is
 * usage rows, and marking their floats costs more than reading them. Anything else is read whole.
 */
function skipped(line: string, keeps: (event: unknown) => boolean): boolean {
  if (line.length >= INT_DIGITS || line.includes("\\u0000")) return false;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return false;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return !keeps((value as Row)["event"]);
}

/** Parses one ledger line; defers on bad JSON, or on a non-object when `strict`. */
export function parseEntryLine(
  line: string,
  strict: boolean | "skipMalformed",
  keeps?: (event: unknown) => boolean,
  allowNulValues = false,
): Row | undefined {
  if (keeps !== undefined && skipped(line, keeps)) return undefined;
  if (pyStrip(line) === "") return undefined;
  const value = parseJson(line, allowNulValues);
  if (value === undefined && strict !== "skipMalformed") deferNow("ledger row needs Python");
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Row;
  if (strict === true) deferNow("ledger row needs Python");
  return undefined;
}

/**
 * `iter_entries`: each object row of the archives and the active file with its position among all
 * their lines and the length of its own. A split, rolled-up, linked or damaged ledger defers. With
 * `events`, a line that cannot hold one of them is skipped without being checked. `strict`, as
 * Python's strict read, defers on a line that is no object.
 */
export function* entriesOf(
  folder: string,
  events?: ReadRequest["events"],
  strict = false,
  keeps?: (event: unknown) => boolean,
): Generator<[pos: number, row: Row, chars: number]> {
  if (isAbsent(folder)) return;
  for (const { pos, text: line } of ledgerLines(
    join(folder, "ledger.jsonl"),
    events ? { events } : {},
  )) {
    const row = parseEntryLine(line, strict, keeps);
    if (row !== undefined) yield [pos, row, line.length];
  }
}

export function* rowsOf(folder: string, events?: ReadRequest["events"]): Generator<Row> {
  for (const [, row] of entriesOf(folder, events)) yield row;
}
