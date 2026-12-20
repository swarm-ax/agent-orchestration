import { createHash } from "node:crypto";
export const MAX_DIFFS = 50;
export type ReplayRow = {
  id: string;
  decision?: unknown;
  result?: unknown;
  outcome?: unknown;
  hold?: unknown;
  action?: unknown;
  output?: unknown;
  calls?: number;
  bytes?: number;
  duration_ms?: number;
};
type Delta = { baseline: number; candidate: number; delta: number; ratio: number | null };
export type Parity = {
  status: "ok" | "diverged";
  total_diffs: number;
  truncated: boolean;
  diffs: { id: string; field: string; baseline?: unknown; candidate?: unknown }[];
  resources: Record<string, Delta>;
};
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  if (value === undefined) return "undefined";
  return JSON.stringify(value);
}
function index(rows: unknown[]): Map<string, ReplayRow> {
  const result = new Map<string, ReplayRow>();
  for (const item of rows) {
    if (item === null || typeof item !== "object" || Array.isArray(item))
      throw new Error("Invalid replay row");
    const row = item as ReplayRow;
    if (typeof row.id !== "string" || row.id === "" || result.has(row.id))
      throw new Error("Invalid or duplicate replay ID");
    for (const key of ["calls", "bytes", "duration_ms"] as const)
      if (
        row[key] !== undefined &&
        (typeof row[key] !== "number" || !Number.isFinite(row[key]) || row[key] < 0)
      )
        throw new Error("Invalid resource value");
    result.set(row.id, row);
  }
  return result;
}
export function compareReplay(
  baseline: ReplayRow[],
  candidate: ReplayRow[],
  maxDiffs = MAX_DIFFS,
): Parity {
  if (!Number.isSafeInteger(maxDiffs) || maxDiffs < 0) throw new Error("Invalid max diffs");
  const a = index(baseline),
    b = index(candidate);
  const diffs: Parity["diffs"] = [];
  const ids = [...new Set([...a.keys(), ...b.keys()])].sort();
  for (const id of ids) {
    const left = a.get(id),
      right = b.get(id);
    if (!left || !right) {
      diffs.push({ id, field: left ? "missing" : "extra" });
      continue;
    }
    for (const field of ["decision", "result", "outcome", "hold", "action", "output"] as const) {
      const x = canonical(left[field]),
        y = canonical(right[field]);
      if (x !== y)
        diffs.push(
          field === "output"
            ? {
                id,
                field,
                baseline: createHash("sha256").update(x).digest("hex"),
                candidate: createHash("sha256").update(y).digest("hex"),
              }
            : { id, field, baseline: left[field], candidate: right[field] },
        );
    }
  }
  const resources: Record<string, Delta> = {};
  for (const key of ["calls", "bytes", "duration_ms"] as const) {
    const x = baseline.reduce((sum, row) => sum + (row[key] ?? 0), 0),
      y = candidate.reduce((sum, row) => sum + (row[key] ?? 0), 0);
    const delta = y - x;
    const ratio = x === 0 ? null : y / x;
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(delta) ||
      (ratio !== null && !Number.isFinite(ratio))
    )
      throw new Error("Resource totals exceed numeric limits");
    resources[key] = { baseline: x, candidate: y, delta, ratio };
  }
  return {
    status: diffs.length ? "diverged" : "ok",
    total_diffs: diffs.length,
    truncated: diffs.length > maxDiffs,
    diffs: diffs.slice(0, maxDiffs),
    resources,
  };
}
export function formatParitySummary(result: Parity): string {
  return `| Status | Differences |\n| --- | ---: |\n| ${result.status} | ${result.total_diffs} |\n\n| Resource | Baseline | Candidate | Delta | Ratio |\n| --- | ---: | ---: | ---: | ---: |\n${Object.entries(
    result.resources,
  )
    .map(
      ([key, value]) =>
        `| ${key} | ${value.baseline} | ${value.candidate} | ${value.delta} | ${value.ratio ?? "n/a"} |`,
    )
    .join("\n")}\n`;
}
