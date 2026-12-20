import type { ReplayRow } from "./shadow.ts";

export function sliceLedger(input: string, start: number, limit: number): string {
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 0)
    throw new Error("Invalid slice");
  return input
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(start, start + limit)
    .join("\n");
}
export function buildReplayRows(sanitizedJsonl: string): ReplayRow[] {
  return sanitizedJsonl
    .split("\n")
    .filter((line) => line !== "")
    .map((line, index) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      const {
        decision,
        result,
        outcome,
        action,
        calls,
        bytes,
        duration_ms,
        ts: _ts,
        ...output
      } = row;
      return {
        id: `row-${String(index + 1).padStart(6, "0")}`,
        decision,
        result,
        outcome,
        action,
        hold: decision === "hold" || outcome === "hold",
        output,
        calls: typeof calls === "number" ? calls : 0,
        bytes: typeof bytes === "number" ? bytes : 0,
        duration_ms: typeof duration_ms === "number" ? duration_ms : 0,
      };
    });
}
