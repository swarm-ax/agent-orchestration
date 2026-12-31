import { parseEntryLine, retention, type Row } from "../../host/ledger.ts";
import { capabilityCache, isProbeEvidence } from "../ledger/capability-cache.ts";
import { rankingLines } from "../ledger/ranking-lines.ts";
import type { ReadFailure } from "../ledger/reader.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { evidenceMicros } from "./probe-clock.ts";
import { checkProbeMarkers } from "./probe-ledger-layout.ts";

export const ACTION = "action: no provider was probed; run select to apply them";
const LEDGER_ADVISORY =
  "advisory: restore read access to the ledger and rerun probe --capabilities";

function failLedger(kind: ReadFailure, reason: string, pendingWork: boolean): never {
  if (pendingWork) deferNow(reason);
  if (kind === "encoding" || kind === "access" || kind === "unreachable")
    return finish(handled(0, [LEDGER_ADVISORY, ACTION]));
  return deferNow(reason);
}

export function readEvidence(
  ledger: string,
  options: {
    useCache: boolean;
    pendingWork: boolean;
    fresh: boolean;
    stamps: Map<string, bigint>;
    wallClockMs: number | undefined;
  },
): { rows: Row[]; cachePresent: boolean } {
  const { useCache, pendingWork, fresh, stamps, wallClockMs } = options;
  const cache = useCache ? capabilityCache(fresh) : undefined;
  let cachePresent = false;
  const keep = retention();
  const rows: Row[] = [];
  for (const { text, segment } of rankingLines(ledger, {
    checkLayout: (suffixes) => {
      checkProbeMarkers(ledger, "refuse", suffixes);
      if (cache !== undefined && cache.sidecars.names.some((name) => suffixes.includes(name)))
        cachePresent = true;
    },
    ...(cache === undefined ? {} : { sidecars: cache.sidecars }),
    fail: (kind, reason) => failLedger(kind, reason, pendingWork || cachePresent || fresh),
  })) {
    // Python skips JSON beyond its recursion limit. Avoid replaying a row only JS accepts.
    if (text.length >= 900) {
      let openings = 0;
      for (const ch of text)
        if ((ch === "[" || ch === "{") && ++openings >= 900)
          deferNow("ledger row nesting needs Python");
    }
    const row = parseEntryLine(text, "skipMalformed");
    if (row === undefined || !isProbeEvidence(row)) continue;
    cache?.observe(segment, row);
    keep(text.length);
    if (typeof row.ts === "string") {
      const stamp = evidenceMicros(row.ts);
      if (
        wallClockMs !== undefined &&
        stamp >= BigInt(wallClockMs) * 1000n &&
        stamp < BigInt(wallClockMs + 1) * 1000n
      )
        deferNow("ledger evidence is within the wall clock current millisecond");
      stamps.set(row.ts, stamp);
    }
    rows.push(row);
  }
  cache?.finish();
  return { rows, cachePresent };
}
