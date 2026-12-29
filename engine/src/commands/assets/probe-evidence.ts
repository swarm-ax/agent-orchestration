import { parseEntryLine, retention, type Row } from "../../host/ledger.ts";
import { capabilityFailure } from "../../outcomes/capabilities.ts";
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
  useCache: boolean,
  pendingWork: boolean,
  stamps: Map<string, bigint>,
  wallClockMs?: number,
): Row[] {
  const keep = retention();
  const rows: Row[] = [];
  for (const { text } of rankingLines(ledger, {
    checkLayout: (suffixes) => {
      checkProbeMarkers(ledger, "refuse", suffixes);
      if (
        useCache &&
        (suffixes.includes(".selection-cache.json") ||
          suffixes.includes(".archives.selection-cache.json"))
      )
        deferNow("cached capability evidence needs Python");
    },
    fail: (kind, reason) => failLedger(kind, reason, pendingWork),
  })) {
    // Python skips JSON beyond its recursion limit. Avoid replaying a row only JS accepts.
    if (text.length >= 900) {
      let openings = 0;
      for (const ch of text)
        if ((ch === "[" || ch === "{") && ++openings >= 900)
          deferNow("ledger row nesting needs Python");
    }
    const row = parseEntryLine(text, "skipMalformed");
    if (row === undefined) continue;
    if (row.event !== "dispatch-check") {
      // The Python ranking summary retains only attributable negative failure and friction rows.
      if ((row.event !== "failure" && row.event !== "friction") || !capabilityFailure(row))
        continue;
    }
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
  return rows;
}
