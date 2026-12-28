import { pythonRegex } from "../parity/regex.ts";
import { ledgerRefKey, UnsupportedBacklog, type BacklogIdentity, type Row } from "./identity.ts";

export type DatedRow = readonly [line: number, row: Row, micros: number];
const token = "[a-z0-9][a-z0-9._/-]{0,159}";
const signature = pythonRegex(`^${token}:${token}:${token}\\Z`);
const gateKinds = ["hold", "rejection", "stop-and-redesign"];
const ignored = [
  "review-required",
  "review-findings",
  "review-followup-ready",
  "review-followup-reset",
  "checks-pending",
  "stale-base",
  "target-tip-unknown",
];

export function validSignature(value: unknown): value is string {
  return typeof value === "string" && signature.test(value);
}

export function gateKind(gate: string, reason: string): string | undefined {
  if (gate === "review-round") {
    if (reason === "redesign") return "stop-and-redesign";
    if (reason === "dirty-range") return "rejection";
  }
  if ((gate === "land-check" || gate.startsWith("land-check-")) && !ignored.includes(reason))
    return "hold";
  return undefined;
}

function identity(row: Row): [string, string] | null {
  const ref = ledgerRefKey(row.ref);
  if (ref !== null && ref !== row.source) return ["ref", ref.toLowerCase()];
  if (typeof row.run_id === "string" && row.run_id !== "") return ["run", row.run_id];
  if (typeof row.issue === "string" && row.issue !== "") return ["issue", row.issue];
  return null;
}

export function rowTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length !== 0;
  if (value instanceof Map) return value.size !== 0;
  if (typeof value === "object" && value !== null) return Object.keys(value).length !== 0;
  return Boolean(value);
}

export function distinctOccurrences(
  rows: readonly DatedRow[],
  model: BacklogIdentity,
  hours: number,
): DatedRow[] {
  const buckets = new Map<string, [number, number]>(),
    latest = new Map<string, number>();
  const occurrences = new Map<number, string | null>();
  for (const [line, row, stamp] of [...rows].sort((a, b) => a[2] - b[2] || a[0] - b[0])) {
    const sig = row.signature;
    if (row.event !== "friction" || !validSignature(sig) || rowTruthy(row.unlinked)) continue;
    const [kind = "", gate = "", reason = ""] = sig.split(":");
    const ref = identity(row);
    if (ref === null || (gateKinds.includes(kind) && gateKind(gate, reason) !== kind)) {
      occurrences.set(line, null);
      continue;
    }
    const base = JSON.stringify([sig, model.repository(row.repo), ref]);
    let [bucket, start] = buckets.get(base) ?? [0, stamp];
    const elapsed = stamp - start;
    if (!Number.isSafeInteger(stamp) || !Number.isSafeInteger(elapsed))
      throw new UnsupportedBacklog("dedup timestamp range");
    if (elapsed / 1e6 >= hours * 3600) {
      bucket++;
      start = stamp;
    }
    buckets.set(base, [bucket, start]);
    const key = JSON.stringify([base, bucket]);
    occurrences.set(line, key);
    latest.set(key, line);
  }
  return rows.filter(([line]) => {
    const key = occurrences.get(line);
    return key === undefined || (key !== null && latest.get(key) === line);
  });
}
