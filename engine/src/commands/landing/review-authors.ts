import type { Entry } from "../review/ledger-read.ts";
import type { Row } from "../review/projection.ts";
import { runKey } from "../review/resolutions.ts";
import { capRefKey } from "../review/review-rows.ts";
import { reviewRow } from "../review/row-types.ts";
import { pyEquals } from "../review/values.ts";
import { aliasRepo, parseForgeItem, type LandingPolicy } from "./entry.ts";
import { PyValueError } from "./forge/errors.ts";
import { entryRole, ledgerRefKey } from "./governance.ts";
import { observeClaim } from "./ref-shadow.ts";

export { ledgerRefKey };

const TELEMETRY = "skill:agent-orchestration";

function matches(p: LandingPolicy, ref: unknown, project: boolean) {
  const key = (value: unknown) => (project ? ledgerRefKey(value) : value);
  return key(ref) === key(p.ref) || Boolean(p.legacyItem && key(ref) === key(p.legacyItem.ref));
}

export function receiptFor(
  p: LandingPolicy,
  entries: readonly Entry[],
  emit: (line: string) => void,
): (base: unknown, head: unknown) => Row {
  return (base: unknown, head: unknown): Row => {
    let found: Row | undefined;
    let evidence: Row | undefined;
    for (const [, raw] of entries) {
      if (raw.get("event") === "implementation") observeClaim(emit, p, raw, "scope");
      if (
        raw.get("component") === TELEMETRY ||
        raw.get("event") !== "implementation" ||
        raw.get("base") !== base ||
        raw.get("head") !== head ||
        aliasRepo(raw.get("repo"), p.aliases) !== p.repo ||
        !matches(p, raw.get("ref"), parseForgeItem(p.ref) !== undefined)
      )
        continue;
      // _unique_scope_receipt ignores identity metadata only for equality. The
      // first full receipt, including that metadata, is hashed as evidence.
      const row = reviewRow(raw);
      const { ref_identity: _identity, ref_shadow: _shadow, ...rest } = row;
      const next = { ...rest, ref: p.ref };
      if (evidence && !pyEquals(evidence, next))
        throw new PyValueError("reconcile conflicting scope author receipts for the current range");
      evidence = next;
      found ??= { ...row, ref: p.ref };
    }
    return found ?? {};
  };
}

export function authorRuns(
  p: LandingPolicy,
  entries: (strict: boolean) => readonly Entry[],
  emit?: (line: string) => void,
): (ref: string, strict: boolean, cap: boolean) => Set<string> {
  return (ref, strict, cap) => {
    const key = cap ? capRefKey : ledgerRefKey;
    const runs = new Set<string>();
    for (const [, r] of entries(strict)) {
      const ev = r.get("event");
      if (
        r.get("component") === TELEMETRY ||
        (ev !== "self-review" && ev !== "select" && ev !== "complete")
      )
        continue;
      if (
        ev !== "self-review" &&
        !["implementer", "orchestrator"].includes(String(entryRole({ role: r.get("role") })))
      )
        continue;
      if (
        emit &&
        (runKey(r.get("run_id")) !== undefined || runKey(r.get("worker_run")) !== undefined)
      )
        observeClaim(emit, p, r, "author");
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
const selections = new Set<unknown>(["select-floor", "select-receipt", "select"]);
export function scopeRows(
  p: LandingPolicy,
  entries: readonly Entry[],
  cap = false,
): LandingPolicy["approvalAssets"][] {
  const rows: LandingPolicy["approvalAssets"][] = [];
  for (const [, r] of entries) {
    if (
      r.get("component") === TELEMETRY ||
      !selections.has(r.get("event")) ||
      aliasRepo(r.get("repo"), p.aliases) !== p.repo ||
      (cap ? capRefKey(r.get("ref")) !== capRefKey(p.ref) : !matches(p, r.get("ref"), true))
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
