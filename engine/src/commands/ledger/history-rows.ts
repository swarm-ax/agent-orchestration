// The ledger rows `history` and `ledger-check` read, in file order.
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { ledgerSegments } from "./store.ts";

export type Row = Record<string, unknown>;

/**
 * `iter_entries`: each object row of the archives and the active file with its position among all
 * their lines. A split, rolled-up, linked or damaged ledger defers.
 */
export function entriesOf(folder: string): [pos: number, row: Row][] {
  if (isAbsent(folder)) return [];
  const entries: [number, Row][] = [];
  let pos = 0;
  for (const text of ledgerSegments(join(realpathSync(folder), "ledger.jsonl"))) {
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    for (const line of lines) {
      const at = pos++;
      if (pyStrip(line) === "") continue;
      const value = parseJson(line);
      if (value === undefined) deferNow("ledger row needs Python");
      if (value !== null && typeof value === "object" && !Array.isArray(value))
        entries.push([at, value as Row]);
    }
  }
  return entries;
}

export const rowsOf = (folder: string): Row[] => entriesOf(folder).map(([, row]) => row);
