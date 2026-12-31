// What the plain retro report reads before it decides: the flags, the guards, and one pass over
// every ledger segment as `_report_entries` filters it.
import { dirname, join, resolve } from "node:path";

import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import { retention } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { resolveAssets } from "./deferred.ts";
import { positionedRows, truthy, type Row } from "./ledger.ts";
import { reportEntry } from "./report-entries.ts";
import { reportInputs } from "./report-inputs.ts";

type Entry = readonly [number, Row];

// Unicode digits and spaces, which only Python classifies, and digits past a double's precision.
const UNSAFE = pythonRegex(String.raw`[^\x00-\x7f]|[0-9]{16}`);

/**
 * The advisory compares and hashes these as Python values, where `1 == True`, long integers differ
 * and a list raises: only text and absent values read the same here.
 */
const plainSignal = (row: Row): boolean =>
  [row.signature, row.repo, row.ref, row.run_id, row.ts].every(
    (value) => value === undefined || value === null || typeof value === "string",
  ) &&
  [row.repo, row.skill_version].every((value) => typeof value !== "string" || !UNSAFE.test(value));

export type ReportRead = ReturnType<typeof reportInputs> & {
  assetsPath: string;
  folder: string;
  ledger: string;
  entries: Entry[];
  signed: Row[];
};

export function readReport(argv: readonly string[], env: RetroEnv): ReportRead {
  const inputs = reportInputs(argv);
  if (hasSteeringEnv(env.env)) deferNow("steering variable");
  const assetsPath = resolveAssets(env);
  const assets = requirePlainAssets(assetsPath, inputs.repo);
  // Python validates harness settings before any report outcome, even an already-running retro.
  if (assets?.has("harnesses") === true) deferNow("harness overlays need Python");
  requirePlainPolicy(resolve(env.cwd), env.env);
  const folder = dirname(assetsPath);
  const ledger = join(folder, "ledger.jsonl");
  const signed: Record<string, unknown>[] = [];
  const entries: Entry[] = [];
  const keep = retention();
  for (const [pos, row] of positionedRows(ledger)) {
    const entry = reportEntry(pos, row, { full: false, sink: signed });
    if (entry === null) continue;
    const { signature, ts } = entry[1];
    if (truthy(signature) && typeof signature !== "string")
      deferNow("a signature that is not text");
    // Python parses the digits of a numeric stamp as a date.
    if (typeof ts === "number") deferNow("a numeric timestamp");
    keep(JSON.stringify(entry[1]).length);
    entries.push(entry);
  }
  if (signed.some((row) => !plainSignal(row))) deferNow("a signal field needs Python");
  return { ...inputs, assetsPath, folder, ledger, entries, signed };
}
