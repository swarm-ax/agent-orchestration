// The events `history --models` prints when no stratum needs computing.
import { flagStamp } from "../commands/ledger/clock.ts";
import { archivesOf, ledgerLines, located, named } from "../commands/ledger/reader.ts";
import { parseEntryLine, retention } from "../host/ledger.ts";
import { isAbsent } from "./sandbox.ts";
import { deferNow } from "./types.ts";

const MODEL_EVENTS = new Set([
  "model-open",
  "model-rollback",
  "model-drift",
  "capability-quarantine",
  "effort-promotion",
]);
const NO_EVIDENCE = new Set(["gate", "filing", "retro-upstream"]);
const fail = (_kind: unknown, reason: string): never => deferNow(reason);

export function modelEvents(
  path: string,
  cacheEnabled: boolean,
  asOf: string | undefined,
): string[] {
  const real = located(path, fail);
  if (real === undefined) return [];
  if (cacheEnabled) {
    // Even an empty active segment causes Python to persist a reader summary.
    if (
      named(real, fail) !== undefined ||
      archivesOf(real).length > 0 ||
      [".model-views-cache.json", ".model-rows-cache.json", ".backlog-cache.json"].some(
        (suffix) => !isAbsent(real + suffix),
      )
    )
      deferNow("model caches need Python");
    return [];
  }

  const events = new Set<string>();
  const keep = retention();
  for (const { text: line } of ledgerLines(real, { stable: true })) {
    const row = parseEntryLine(line, true);
    if (row === undefined) continue;
    const kind = row.event;
    if (typeof kind === "string" && NO_EVIDENCE.has(kind)) continue;
    if (typeof kind !== "string" || !MODEL_EVENTS.has(kind))
      deferNow("model evidence needs Python");
    if (typeof row.ts !== "string") deferNow("timestamp value needs Python");
    const ts = utcStamp(row.ts);
    // Text with empty strata prints no events. JSON uses an explicit cutoff.
    if (asOf === undefined || ts > asOf) continue;
    const model = typeof row.model === "string" ? row.model : "";
    // Lexical comparison of ASCII strings matches Python's tuple order.
    if (Array.from(model).some((char) => char < " " || char > "~"))
      deferNow("model spelling needs Python");
    const key = [ts, kind, model].join("\0");
    if (!events.has(key)) keep(key.length);
    events.add(key);
  }
  return [...events]
    .sort()
    .reverse()
    .map((key) => {
      const [ts, kind, model] = key.split("\0");
      return `{"ts": ${JSON.stringify(ts)}, "kind": ${JSON.stringify(kind)}, "model": ${JSON.stringify(model)}}`;
    });
}

export function utcStamp(value: string): string {
  const stamp = new Date(flagStamp(value));
  if (stamp.getUTCFullYear() >= 9999) deferNow("year out of range");
  return stamp.toISOString().slice(0, 19) + "+00:00";
}

/** Python's `datetime.isoformat()` in UTC for a JS millisecond instant. */
export function utcIso(nowMs: number): string {
  const iso = new Date(nowMs).toISOString();
  return iso.endsWith(".000Z") ? `${iso.slice(0, 19)}+00:00` : `${iso.slice(0, 23)}000+00:00`;
}
