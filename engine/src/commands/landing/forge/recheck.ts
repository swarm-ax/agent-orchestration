// `orch_landing_base.recheck_ledger_before_execution` (B7a P8a, Architect #52 point 3).
import { Defer } from "../../review/report-text.ts";
import { HOLD, stop, type LandingStop } from "../stop.ts";

export type RevalidateFn = () => LandingStop | null;
export type RecheckPorts = {
  readonly lock: <T>(dl: number | undefined, work: () => T) => T;
  readonly revision: () => unknown;
  readonly advanceIfUnaffected?: (current: unknown) => boolean;
  readonly reloadUnlocked?: () => unknown;
  readonly refreshLocked: () => void;
};
const none = (a: Readonly<Record<string, unknown>>, k: string): boolean =>
  a[k] === undefined || a[k] === null;

/** Structural equality for ledger revision tokens (strings, numbers, or nested tuples). */
export function sameRevision(l: unknown, r: unknown): boolean {
  if (Object.is(l, r)) return true;
  const both = Array.isArray(l) && Array.isArray(r) && l.length === r.length;
  return both && l.every((x, i) => sameRevision(x, r[i]));
}

/** `recheck_ledger_before_execution(core, a, ledger_path, deadline=..., on_stable=...)`. */
export function recheckLedger(
  a: Record<string, unknown>,
  ports?: RecheckPorts,
  dl?: number,
  onStable?: () => void,
): LandingStop | null {
  if (none(a, "_landing_evidence_revision") || none(a, "_revalidate_ledger_decision")) {
    onStable?.();
    return null;
  }
  const revalidate = a["_revalidate_ledger_decision"];
  if (typeof revalidate !== "function" || ports === undefined)
    throw new Defer("ledger recheck requires recheck ports and callable revalidator");
  for (let i = 0; i < 8; i++) {
    const stable = ports.lock(dl, () => {
      const cur = ports.revision();
      if (
        sameRevision(cur, a["_landing_evidence_revision"]) ||
        ports.advanceIfUnaffected?.(cur) === true
      ) {
        a["_landing_evidence_revision"] = cur;
        onStable?.();
        return true;
      }
      if (!ports.reloadUnlocked) {
        ports.refreshLocked();
        a["_landing_evidence_revision"] = cur;
      }
      return false;
    });
    if (stable) return null;
    if (ports.reloadUnlocked) a["_landing_evidence_revision"] = ports.reloadUnlocked();
    const held = (revalidate as RevalidateFn)();
    if (held !== null) return held;
  }
  return stop(HOLD + "review ledger changed continuously during verification; rerun land-check", 3);
}
