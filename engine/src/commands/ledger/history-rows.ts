// The ledger rows `history` and `ledger-check` read, in file order.
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { ledgerLines } from "./store.ts";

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
 * their lines and the length of its own. A split, rolled-up, linked or damaged ledger defers.
 */
export function* entriesOf(folder: string): Generator<[pos: number, row: Row, chars: number]> {
  if (isAbsent(folder)) return;
  let pos = 0;
  for (const line of ledgerLines(join(realpathSync(folder), "ledger.jsonl"))) {
    const at = pos++;
    if (pyStrip(line) === "") continue;
    const value = parseJson(line);
    if (value === undefined) deferNow("ledger row needs Python");
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      yield [at, value as Row, line.length];
  }
}

export function* rowsOf(folder: string): Generator<Row> {
  for (const [, row] of entriesOf(folder)) yield row;
}
