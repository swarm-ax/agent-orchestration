// The finding counts a recorded review round stands for after ITEMS and orchestrator adjudications:
// projected in orch_review_adjudicate.py. Every review outcome reads counts through it.

import { PyFloat } from "../landing/forge/py-json.ts";

/** A parsed ledger row; every value keeps its JSON type. */
export type Row = Readonly<Record<string, unknown>>;
interface Item {
  readonly finding_id: string;
  readonly original_class: string;
  readonly original_reach: string;
}
interface Adjudication {
  readonly finding_id: string;
  readonly adjudicated_class: string;
}

export const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Python truthiness for JSON values. */
export function truthy(value: unknown): boolean {
  if (value instanceof PyFloat) return value.value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isMap(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

function lineageRatchet(row: Row): boolean {
  const depth = row.lineage_depth;
  return row.scope !== "merge-resolution" && Number.isInteger(depth) && Number(depth) >= 1;
}

/** A count as Python adds it: `True` is 1 and `False` is 0; other non-numbers raise. */
function numberAt(counts: Record<string, unknown>, kind: string, fallback?: number): number {
  const value = Object.hasOwn(counts, kind) ? counts[kind] : fallback;
  if (typeof value === "boolean") return Number(value);
  if (typeof value !== "number") throw new TypeError(`finding class ${kind} has no count`);
  return value;
}

const FIELD = { writable: true, enumerable: true, configurable: true };
/** `result[key] = value` as Python sets a dict key: an own key, even `__proto__`. */
export const put = (result: Record<string, unknown>, key: string, value: unknown): object =>
  Object.defineProperty(result, key, { ...FIELD, value });

/** Moves one count per adjudicated item, and per contrived `other` item to accepted-risk. */
function moveItems(result: Record<string, unknown>, row: Row): void {
  const adjudications = (row._adjudications ?? []) as readonly Adjudication[];
  const changes = new Map(adjudications.map((d) => [d.finding_id, d.adjudicated_class]));
  for (const item of (row.items ?? []) as readonly Item[]) {
    const kind = item.original_class;
    let target = changes.get(item.finding_id) ?? "";
    if (target === "" && kind === "other" && item.original_reach === "contrived")
      target = "accepted-risk";
    if (target === "") continue;
    put(result, kind, numberAt(result, kind) - 1);
    if (result[kind] === 0) delete result[kind];
    put(result, target, numberAt(result, target, 0) + 1);
  }
}

/** `adjudicate.projected(row, options)`; raises where Python raises KeyError or TypeError. */
export function projectedCounts(
  row: Row,
  options: { readonly block_other_in_delta?: unknown },
): unknown {
  const counts = row.finding_classes;
  if (!isMap(counts) || Object.keys(counts).length === 0) return counts;
  const ratchet = row.scope === "delta" || truthy(row.delta_from) || lineageRatchet(row);
  if (!truthy(row.items) && !(ratchet && Object.hasOwn(counts, "other"))) return counts;
  const result = { ...counts };
  moveItems(result, row);
  if (ratchet && options.block_other_in_delta !== true && Object.hasOwn(result, "other")) {
    const other = numberAt(result, "other");
    delete result.other;
    result["follow-up"] = numberAt(result, "follow-up", 0) + other;
  }
  return result;
}
