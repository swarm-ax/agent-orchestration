import { pyTruthy } from "../commands/landing/forge/py-value.ts";
import { safeRef, refIdentity } from "../commands/ledger/attempt.ts";
import { entryRole, ledgerRefKey, parsePme } from "../commands/review/ledger-fields.ts";
import { preference } from "../core/assets.ts";
import { HANDBACK_OUTCOMES, stampOf } from "../outcomes/rows.ts";
import { norm, resolver, truthy, type Catalog } from "../reviewer-selection/entry.ts";
import type { HandbackRow } from "./handback-attribution.ts";
import type { HandbackLookup } from "./handback-lookup.ts";
import { deferNow } from "./types.ts";

function isLocal(row: HandbackRow): boolean {
  if (typeof row.repo !== "string" || typeof row.ref !== "string" || !safeRef(row.ref))
    return false;
  if (!Object.hasOwn(row, "ref_identity")) return true;
  const stored = row.ref_identity;
  const expected = Object.entries(refIdentity(row.repo, row.ref));
  return (
    stored instanceof Map &&
    stored.size === expected.length &&
    expected.every(([key, value]) => stored.get(key) === value)
  );
}

function globalKey(row: HandbackRow, label: string | null): string | undefined {
  if (entryRole(row) !== "implementer") return undefined;
  if (typeof row.repo !== "string" && (row.repo ?? null) !== null) return undefined;
  if (typeof row.run_id !== "string" && (row.run_id ?? null) !== null) return undefined;
  const repo = typeof row.repo === "string" ? row.repo : null;
  const run = typeof row.run_id === "string" ? row.run_id : null;
  return JSON.stringify([repo, label, run]);
}

function scopeKey(
  row: HandbackRow,
  label: string | null,
  pos: number,
  lookup: HandbackLookup,
): string | undefined {
  if (
    lookup.ref === "" ||
    lookup.ref === "item" ||
    row.component === "skill:agent-orchestration" ||
    typeof row.ts !== "string"
  )
    return undefined;
  if (typeof row.role === "string" && row.role !== "" && row.role !== "implementer")
    return undefined;
  if (pyTruthy(row.ref_identity) && !isLocal(row))
    deferNow("handback completion has unmodelled item identity");
  if (label !== lookup.ref) return undefined;
  if (row.ref !== label && !isLocal(row))
    deferNow("handback completion has an alternate item spelling");
  const repo = typeof row.repo === "string" && row.repo.trim() !== "" ? row.repo : null;
  if (repo !== null && lookup.repo !== "" && lookup.alias(repo) !== lookup.repo) return undefined;
  const run = typeof row.run_id === "string" && row.run_id !== "" ? row.run_id : pos;
  return JSON.stringify([repo, run]);
}

function recentCompletion(row: HandbackRow, now: number, hours: number): boolean {
  if (row.event !== "complete" || !HANDBACK_OUTCOMES.includes(row.outcome)) return false;
  const stamp = stampOf(row.ts);
  return stamp !== undefined && now >= stamp && now - stamp <= hours * 3_600_000_000;
}

export function observeHandbacks(
  strict: boolean,
  rows: readonly HandbackRow[],
  lookup: HandbackLookup,
  effective: string,
  catalog: Catalog,
  header: string[],
): number {
  const { ref, limit, now, hours, options } = lookup;
  if (ref !== "" && !strict) deferNow("handback scope needs a ledger of objects");
  const resolve = resolver(catalog);
  const group = (value: unknown): string => {
    const pme = parsePme(value);
    if (pme === undefined) return "";
    const [provider, model, effort] = pme;
    const id = resolve(model, true, true)[0]?.get("id");
    return `${provider}:${typeof id === "string" ? id : norm(model)}@${effort}`;
  };
  const target = group(effective);
  const blocked = preference(options, "select.count_design_blocks") === true;
  const global = new Map<string, HandbackRow>();
  const scoped = new Map<string, HandbackRow>();
  if (ref !== "" && (!safeRef(ref) || truthy(preference(options, "review.repo_transfers"))))
    deferNow("handback item scope needs Python");
  for (const [pos, row] of rows.entries()) {
    if (
      ref !== "" &&
      (row.event === "identity-correction" ||
        pyTruthy(row.parent_digest) ||
        pyTruthy(row.parent_row_id) ||
        pyTruthy(row.amendment_of) ||
        pyTruthy(row.amends))
    )
      deferNow("handback identity evidence needs Python");
    if (!recentCompletion(row, now, hours)) continue;
    const label = ledgerRefKey(row.ref);
    const all = globalKey(row, label);
    if (all !== undefined) global.set(all, row);
    const item = scopeKey(row, label, pos, lookup);
    if (item !== undefined) scoped.set(item, row);
  }
  const counts = (row: HandbackRow): boolean =>
    (blocked || row.outcome === "incomplete") && group(row.effective) === target;
  const total = [...global.values()].filter(counts).length;
  if (total >= limit)
    header.push(`advisory: select would demote ${target} (${total} early handbacks in ${hours}h)`);
  return [...scoped.values()].filter(counts).length;
}
