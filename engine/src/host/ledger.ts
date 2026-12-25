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
const RETAINED = 64 * 1024 * 1024;

/** Counts what a reader keeps from the ledger; a negative count gives it back. */
export function retention(): (chars: number) => void {
  let held = 0;
  return (chars) => {
    held += chars;
    if (held > RETAINED) deferNow("ledger keeps too much in memory");
  };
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
): Generator<[pos: number, row: Row, chars: number]> {
  if (isAbsent(folder)) return;
  for (const { pos, text: line } of ledgerLines(
    join(folder, "ledger.jsonl"),
    events ? { events } : {},
  )) {
    if (pyStrip(line) === "") continue;
    const value = parseJson(line);
    if (value === undefined) deferNow("ledger row needs Python");
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      yield [pos, value as Row, line.length];
    else if (strict) deferNow("ledger row needs Python");
  }
}

export function* rowsOf(folder: string, events?: ReadRequest["events"]): Generator<Row> {
  for (const [, row] of entriesOf(folder, events)) yield row;
}
