// The tracked `select` answer while every offer that meets the tier is exhausted: exit 4, the
// resume follow-up and the pending gate, and never a receipt.
import type { Offers } from "./exhausted-tier.ts";
import { holdInputs } from "./quota-hold-inputs.ts";
import { writeQuotaHold } from "./quota-hold-write.ts";
import { FOLLOWUP, quotaHold } from "./quota-hold.ts";
import { ledgerOf } from "./record-state.ts";
import type { ReviewerCall } from "./reviewer-select.ts";
import type { SelectHold } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { saveArchiveCache } from "./select-ledger.ts";
import {
  action,
  conflictDefer,
  deferNow,
  handled,
  mustSurface,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

/** The input digest of a recording that may find a gate left pending once it holds the lock. */
export function gateDigest(
  call: ReviewerCall,
  host: SelectHost,
  env: RoutingEnv,
): string | undefined {
  try {
    return env.queryFiles?.locked && holdInputs(call, host, env).inputDigest;
  } catch {
    return undefined;
  }
}

/** A hold of a recording needs the gate index read as Python reads it (#3447). */
export function requireAnswerableHold(env: RoutingEnv): void {
  if (env.queryFiles?.locked !== undefined) deferNow("a hold with --catalog needs Python");
}

export function trackedQuotaHold(
  offers: Offers,
  call: ReviewerCall,
  host: SelectHost,
  env: RoutingEnv,
  held: SelectHold,
): RoutingResult | undefined {
  requireAnswerableHold(env);
  if (host.queryOnly === true) deferNow("query cannot record a quota hold");
  if (call.plan !== undefined || call.range !== undefined) return undefined;
  if (held.shadowed === true || held.aliased === true) return undefined;
  const hold = quotaHold(offers, call, host);
  if (hold === undefined) return undefined;
  if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
  // Python stores the canonical pool but prints the offered spelling.
  const provider = hold.needs.startsWith("provider:") ? hold.needs.slice(9).split("/")[0] : "";
  if (provider !== undefined && provider !== "" && offers.poolId(provider) !== provider)
    deferNow("a follow-up on a pool alias");
  let written: ReturnType<typeof writeQuotaHold>;
  try {
    const verify = () => {
      if (!host.journal.verify()) conflictDefer("the host changed meanwhile");
    };
    const { ref, runId } = call;
    const at = {
      ledger: ledgerOf(host),
      ref,
      runId,
      nowMs: host.now.ms,
      verify,
      capMarks: held.capMarks,
    };
    written = writeQuotaHold({ ...holdInputs(call, host, env), ...at }, hold, env);
  } catch (error) {
    if (mustSurface(error)) throw error;
    return deferNow(error instanceof Error ? error.message : "the hold needs Python");
  }
  saveArchiveCache(host.pending, env.env);
  return handled(4, [
    ...held.advisories,
    ...hold.notes,
    written.line,
    ...hold.tail,
    ...written.gateNotes,
    action(`${hold.until}; ${FOLLOWUP[written.status]}`),
  ]);
}
