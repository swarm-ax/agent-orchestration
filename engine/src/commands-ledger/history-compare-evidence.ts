import { createHash } from "node:crypto";

import { ledgerLines } from "../commands/ledger/reader.ts";
import { entryRole } from "../commands/review/ledger-fields.ts";
import { runKey } from "../commands/shared/run-id.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { parseEntryLine, retention } from "../host/ledger.ts";
import type { Attempt, Canonical, Row } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { parseInstant, pyDumps } from "../supervision/text.ts";
import { deferNow } from "./types.ts";

const DIGIT = pythonRegex("^[0-9]");
const ISO = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T(?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9](?:\.[0-9]+)?)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?)?\Z`,
);

/** A cold Python cache is derived from the ledger. An existing cache can supply evidence. */
export function requireColdCache(path: string, enabled: boolean): void {
  if (enabled && !isAbsent(path + ".compare-cache.json")) deferNow("compare cache needs Python");
}

export function compareStamp(value: unknown, offset = false): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return deferNow("timestamp value needs Python");
  if (!DIGIT.test(value) || value.startsWith("0000")) return undefined;
  if (!ISO.test(value)) return deferNow("timestamp form needs Python");
  const parsed = parseInstant(value);
  if (parsed === undefined || (offset && !parsed.offset)) return undefined;
  if (Math.abs(parsed.micros) > Number.MAX_SAFE_INTEGER / 2)
    deferNow("timestamp precision needs Python");
  return parsed.micros;
}

const SOURCES = ["claude", "codex", "manual", "t3"];
export type Tokens = (attempt: Attempt) => number | null;
type Observation = { stamp: number; model: string | null; tokens: number | null };
type Usage = Map<string, Observation>;

function usageValue(raw: unknown, field: string): number | null {
  const value = (raw as Record<string, { value?: unknown }> | null)?.[field]?.value;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  if (!Number.isSafeInteger(value)) deferNow("large token count");
  return value;
}

function addUsage(usage: Usage, row: Row, now: number, live: boolean): void {
  const key = row.run_key;
  if (typeof key !== "string" || key === "" || entryRole(row) !== "implementer") return;
  const observed = row.observed_at;
  const stamp = compareStamp(typeof observed === "string" && observed !== "" ? observed : row.ts);
  if (Boolean(observed) && typeof observed !== "string") deferNow("usage timestamp needs Python");
  if (live && stamp !== undefined && stamp >= now) deferNow("comparison wall clock needs Python");
  if (stamp === undefined || stamp > now || stamp < (usage.get(key)?.stamp ?? -Infinity)) return;
  const input = usageValue(row.usage, "input_tokens");
  const output = usageValue(row.usage, "output_tokens");
  const model = typeof row.model === "string" ? row.model : null;
  usage.set(key, {
    stamp,
    model,
    tokens: input === null || output === null ? null : input + output,
  });
}

function attemptTokens(usage: Usage, canonical: Canonical, attempt: Attempt): number | null {
  if (usage.size === 0 || attempt.workerRuns.size === 0) return null;
  let total = 0;
  for (const run of attempt.workerRuns) {
    let latest: Observation | undefined;
    if (runKey(run) === undefined) return null;
    for (const source of SOURCES) {
      const payload = pyDumps([source, run]);
      const item = usage.get(createHash("sha256").update(payload).digest("hex"));
      if (item?.tokens === null || item === undefined) continue;
      if (item.stamp < (attempt.start ?? -Infinity) || item.stamp <= (latest?.stamp ?? -Infinity))
        continue;
      if (item.model === null || canonical(item.model) === attempt.rung[1]) latest = item;
    }
    if (latest === undefined || latest.tokens === null) return null;
    total += latest.tokens;
  }
  return Number.isSafeInteger(total) ? total : deferNow("large token count");
}

export function compareEvidence(
  path: string,
  now: number,
  canonical: Canonical,
  live: boolean,
): { rows: Row[]; tokens: Tokens } {
  const rows: Row[] = [];
  const usage: Usage = new Map();
  const retain = retention();
  for (const { text } of ledgerLines(path, { stable: true })) {
    const row = parseEntryLine(text, false);
    if (row === undefined) continue;
    retain(text.length);
    if (row.event === "usage") addUsage(usage, row, now, live);
    else {
      const stamp = compareStamp(row.ts);
      if (stamp === undefined) continue;
      if (live && stamp >= now) deferNow("comparison wall clock needs Python");
      if (Object.hasOwn(row.finding_classes ?? {}, "\0float")) deferNow("non-mapping findings");
      rows.push(row);
    }
  }
  return { rows, tokens: (attempt) => attemptTokens(usage, canonical, attempt) };
}
