import type { Entry } from "../review/ledger-read.ts";
import type { Row } from "../review/projection.ts";
import { runKey } from "../review/resolutions.ts";
import { capRefKey } from "../review/review-rows.ts";
import { reviewRow } from "../review/row-types.ts";
import { pyEquals } from "../review/values.ts";
import { PyValueError } from "./forge/errors.ts";
import { entryRole, ledgerRefKey } from "./governance.ts";
import { aliasRepo } from "./identity.ts";
import type { LandingPolicy } from "./policy.ts";

export { ledgerRefKey };

export function receiptFor(
  p: LandingPolicy,
  entries: readonly Entry[],
): (base: unknown, head: unknown) => Row {
  return (base: unknown, head: unknown): Row => {
    let found: Row | undefined;
    for (const [, raw] of entries) {
      if (
        raw.get("event") !== "implementation" ||
        raw.get("base") !== base ||
        raw.get("head") !== head ||
        aliasRepo(raw.get("repo"), p.aliases) !== p.repo ||
        !(raw.get("ref") === p.ref || (p.legacyItem && raw.get("ref") === p.legacyItem.ref))
      )
        continue;
      const { ref_identity: _identity, ref_shadow: _shadow, ...row } = reviewRow(raw);
      const next = { ...row, ref: p.ref };
      if (found && !pyEquals(found, next))
        throw new PyValueError("reconcile conflicting scope author receipts for the current range");
      found = next;
    }
    return found ?? {};
  };
}

export function authorRuns(
  p: LandingPolicy,
  entries: (strict: boolean) => readonly Entry[],
): (ref: string, strict: boolean, cap: boolean) => Set<string> {
  return (ref, strict, cap) => {
    const key = cap ? capRefKey : ledgerRefKey;
    const runs = new Set<string>();
    for (const [, r] of entries(strict)) {
      const ev = r.get("event");
      if (ev !== "self-review" && ev !== "select" && ev !== "complete" && ev !== "implementation")
        continue;
      if (
        ev !== "self-review" &&
        !["implementer", "orchestrator"].includes(String(entryRole({ role: r.get("role") })))
      )
        continue;
      const name = aliasRepo(r.get("repo"), p.aliases);
      if (name === null || !p.names.has(name) || key(r.get("ref")) !== key(ref)) continue;
      for (const k of ["run_id", "worker_run"]) {
        const run = runKey(r.get(k));
        if (run !== undefined) runs.add(run);
      }
    }
    return runs;
  };
}
export function scopeRows(
  p: LandingPolicy,
  entries: readonly Entry[],
): LandingPolicy["approvalAssets"][] {
  const rows: LandingPolicy["approvalAssets"][] = [];
  for (const [, r] of entries) {
    if (
      r.get("event") !== "select" ||
      aliasRepo(r.get("repo"), p.aliases) !== p.repo ||
      !(r.get("ref") === p.ref || (p.legacyItem && r.get("ref") === p.legacyItem.ref))
    )
      continue;
    const row: LandingPolicy["approvalAssets"] = new Map();
    for (const key of ["role", "complexity", "base", "head"]) {
      const value = r.get(key);
      if (typeof value === "string") row.set(key, value);
    }
    rows.push(row);
  }
  return rows;
}
