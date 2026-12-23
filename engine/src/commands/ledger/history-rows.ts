// The ledger rows `history` reads, in file order.
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import { readIfPresent } from "../ops/files.ts";
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { rotated } from "./store.ts";

const MAX_BYTES = 1024 * 1024;

export type Row = Record<string, unknown>;

/** The rows of the one active ledger file; a split, rotated, linked or damaged one defers. */
export function rowsOf(folder: string): Row[] {
  if (isAbsent(folder)) return [];
  const real = join(realpathSync(folder), "ledger.jsonl");
  if (!isAbsent(real + ".order") || !isAbsent(real + ".usage.jsonl") || rotated(real))
    deferNow("split or rotated ledger");
  if (isAbsent(real)) return [];
  if (!lstatSync(real).isFile()) deferNow("ledger is not a plain file");
  const body = readIfPresent(real, MAX_BYTES) ?? "";
  if (body.includes("\r")) deferNow("carriage return in the ledger");
  const rows: Row[] = [];
  for (const line of body.split("\n")) {
    if (pyStrip(line) === "") continue;
    const value = parseJson(line);
    if (value === undefined) deferNow("ledger row needs Python");
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      rows.push(value as Row);
  }
  return rows;
}
