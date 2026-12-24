// The ledger rows a receipt lookup reads.
import { ledgerLines } from "../commands/ledger/reader.ts";
import { parseRows } from "../commands/retro/ledger.ts";
import { retention } from "../host/ledger.ts";

export type Entry = { row: Readonly<Record<string, unknown>>; line: string };

/**
 * The receipt and binding rows of the archives and the active file. A split or rolled-up ledger
 * defers, as does more matching text than a reader keeps.
 */
export function receiptEntries(ledger: string): Entry[] {
  const keep = retention();
  const entries: Entry[] = [];
  for (const { text: line } of ledgerLines(ledger, { events: ["select-receipt", "select"] })) {
    keep(line.length);
    for (const row of parseRows(line)) entries.push({ row, line });
  }
  return entries;
}
