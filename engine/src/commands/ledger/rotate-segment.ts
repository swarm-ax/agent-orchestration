import { lstatSync } from "node:fs";
import { dirname } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { ARCHIVE, suffixesOf } from "./reader.ts";

const NUMBER = pythonRegex(String.raw`^[0-9]{16}\Z`);
const SEGMENT = pythonRegex(String.raw`^\.(archive|rollup)-[0-9]{16}\Z`);
const TRAILING_NINES = pythonRegex(String.raw`9+\Z`);
export const MAX_INDEX_BYTES = 1024 * 1024;

/** Rollup files beside `real`: streaming readers defer when retention has compacted the ledger. */
export const rolledUp = (real: string): boolean =>
  isAbsent(dirname(real)) ? false : suffixesOf(real).some((suffix) => suffix.startsWith(".rollup"));

/** An archive name `segment_names` may ask to repair. */
export const hasOddArchive = (real: string): boolean =>
  suffixesOf(real).some((suffix) => suffix.startsWith(".archive-") && !ARCHIVE.test(suffix));

function rollupThrough(path: string): string {
  const text = textOf(readBounded(path, MAX_INDEX_BYTES), MAX_INDEX_BYTES);
  if (text === undefined) return deferNow("unreadable ledger rollup index");
  return publishedRollup(text)?.through ?? deferNow("invalid ledger rollup index");
}

export function publishedRollup(text: string): { through: string; data: unknown } | undefined {
  let index: {
    version?: number;
    through?: string;
    data?: unknown;
    sources?: unknown;
  } | null;
  try {
    index = JSON.parse(text) as typeof index;
  } catch {
    return undefined;
  }
  if (
    index?.version !== 1 ||
    typeof index.through !== "string" ||
    !NUMBER.test(index.through) ||
    index.sources === null ||
    typeof index.sources !== "object" ||
    Array.isArray(index.sources)
  )
    return undefined;
  return { through: index.through, data: index.data };
}

/** Next name under the ledger writer lock, including the retention rollups Python counts. */
export function nextArchive(real: string): string {
  const suffixes = suffixesOf(real);
  const through = suffixes.includes(".rollup") ? rollupThrough(real + ".rollup") : "";
  let last = through === "" ? "0000000000000000" : through;
  for (const suffix of suffixes) {
    if (!SEGMENT.test(suffix)) continue;
    const number = suffix.slice(-16);
    if (suffix.startsWith(".archive-") && number <= through) continue;
    if (number > last) last = number;
  }
  const firstBelowNine = last.replace(TRAILING_NINES, "").length;
  const number =
    firstBelowNine === 0
      ? "10000000000000000"
      : last.slice(0, firstBelowNine - 1) +
        String(Number(last.charAt(firstBelowNine - 1)) + 1) +
        "0".repeat(last.length - firstBelowNine);
  return `${real}.archive-${number}`;
}

/** Validate the segment namespace even when only the second row of a batch might rotate. */
export function checkRotationSegments(real: string): void {
  if (isAbsent(dirname(real))) return;
  for (const suffix of suffixesOf(real)) {
    if (!suffix.startsWith(".archive-") && !suffix.startsWith(".rollup")) continue;
    const info = lstatSync(real + suffix, { throwIfNoEntry: false });
    if (info?.isFile() !== true || (suffix !== ".rollup" && !SEGMENT.test(suffix)))
      deferNow("quota history archive needs Python");
    if (suffix === ".rollup") rollupThrough(real + suffix);
  }
}
