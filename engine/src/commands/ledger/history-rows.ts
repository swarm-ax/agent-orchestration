// The ledger rows `history` reads, in file order.
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { ledgerSegments } from "./store.ts";

export type Row = Record<string, unknown>;

/**
 * The object rows of the archives and the active file. A split, rolled-up, linked or damaged ledger
 * defers.
 */
export function rowsOf(folder: string): Row[] {
  if (isAbsent(folder)) return [];
  const rows: Row[] = [];
  for (const text of ledgerSegments(join(realpathSync(folder), "ledger.jsonl")))
    for (const line of text.split("\n")) {
      if (pyStrip(line) === "") continue;
      const value = parseJson(line);
      if (value === undefined) deferNow("ledger row needs Python");
      if (value !== null && typeof value === "object" && !Array.isArray(value))
        rows.push(value as Row);
    }
  return rows;
}
