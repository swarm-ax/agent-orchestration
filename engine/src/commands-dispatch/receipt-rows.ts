// The ledger rows a receipt lookup reads.
import { ledgerLines } from "../commands/ledger/reader.ts";
import { get, parseRows } from "../commands/retro/ledger.ts";
import { retention } from "../host/ledger.ts";

export type Entry = { row: Readonly<Record<string, unknown>>; line: string };

/**
 * The receipt and binding rows of the archives and the active file, filtered by `run_id === selection`
 * while streaming when `selection` is given. A split or rolled-up ledger defers, as does more
 * matching text than a reader keeps.
 */
export function receiptEntries(ledger: string, selection?: string): Entry[] {
  const keep = retention();
  const entries: Entry[] = [];
  const request = {
    events: ["select-receipt", "select"],
    ...(selection === undefined ? {} : { refs: [selection] }),
  };
  for (const { text: line } of ledgerLines(ledger, request)) {
    for (const row of parseRows(line)) {
      if (selection !== undefined && get(row, "run_id") !== selection) continue;
      keep(line.length);
      entries.push({ row, line });
    }
  }
  return entries;
}
