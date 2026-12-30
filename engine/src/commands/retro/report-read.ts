// What the plain retro report reads before it decides: the flags, the guards, and one pass over
// every ledger segment as `_report_entries` filters it.
import { dirname, join, resolve } from "node:path";

import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import { retention } from "../../host/ledger.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { resolveAssets } from "./deferred.ts";
import { positionedRows, type Row } from "./ledger.ts";
import { reportEntry } from "./report-entries.ts";
import { reportInputs } from "./report-inputs.ts";

type Entry = readonly [number, Row];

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
  requirePlainAssets(assetsPath, inputs.repo);
  requirePlainPolicy(resolve(env.cwd), env.env);
  const folder = dirname(assetsPath);
  const ledger = join(folder, "ledger.jsonl");
  const signed: Record<string, unknown>[] = [];
  const entries: Entry[] = [];
  const keep = retention();
  for (const [pos, row] of positionedRows(ledger)) {
    const entry = reportEntry(pos, row, { full: false, sink: signed });
    if (entry === null) continue;
    const signature = entry[1].signature ?? "";
    if (typeof signature !== "string") deferNow("a signature that is not text");
    keep(JSON.stringify(entry[1]).length);
    entries.push(entry);
  }
  return { ...inputs, assetsPath, folder, ledger, entries, signed };
}
