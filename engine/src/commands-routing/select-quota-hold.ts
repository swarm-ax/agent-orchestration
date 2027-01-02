// The tracked `select` answers that wait, and never write a receipt: exit 4 while every offer that
// meets the tier is exhausted, with the resume follow-up and the pending gate; exit 0 while the pick's
// instance is full, with the pending gate alone.
import type { Offers } from "./exhausted-tier.ts";
import { holdInputs } from "./quota-hold-inputs.ts";
import { prepareInstanceQueue, writeQuotaHold } from "./quota-hold-write.ts";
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

/** The forms whose hold the port does not write. */
const unported = (call: ReviewerCall, held: SelectHold): boolean =>
  call.plan !== undefined ||
  call.range !== undefined ||
  call.override !== undefined ||
  held.shadowed === true ||
  held.aliased === true;

function holdTarget(call: ReviewerCall, host: SelectHost, env: RoutingEnv, held: SelectHold) {
  const verify = () => {
    if (!host.journal.verify()) conflictDefer("the host changed meanwhile");
  };
  const at = {
    ledger: ledgerOf(host),
    ref: call.ref,
    runId: call.runId,
    nowMs: host.now.ms,
    verify,
    capMarks: held.capMarks,
  };
  return { ...holdInputs(call, host, env), ...at };
}

/** Any doubt met before the write leaves the hold to Python. */
function written<T>(write: () => T): T {
  try {
    return write();
  } catch (error) {
    if (mustSurface(error)) throw error;
    return deferNow(error instanceof Error ? error.message : "the hold needs Python");
  }
}

/** `gate.hold("queue_step")`: returns its write. Whatever leaves it to Python does so here. */
export function prepareQueue(
  call: ReviewerCall,
  host: SelectHost,
  env: RoutingEnv,
  held: SelectHold,
): () => string[] {
  requireAnswerableHold(env);
  if (host.queryOnly === true || unported(call, held)) deferNow("instance caps");
  if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
  const write = written(() => prepareInstanceQueue(holdTarget(call, host, env, held), env));
  return () => {
    const notes = written(write);
    saveArchiveCache(host.pending, env.env);
    return notes;
  };
}

export function surfaceLines(rule?: string): string[] {
  if (rule === undefined || rule === "") return [];
  const surface = ["bounded-work", "harness"].includes(rule) ? "subagent" : "conversation";
  return [`surface: ${surface} (${rule})`];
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
  if (unported(call, held)) return undefined;
  const hold = quotaHold(offers, call, host);
  if (hold === undefined) return undefined;
  if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
  // Python stores the canonical pool but prints the offered spelling.
  const provider = hold.needs.startsWith("provider:") ? hold.needs.slice(9).split("/")[0] : "";
  if (provider !== undefined && provider !== "" && offers.poolId(provider) !== provider)
    deferNow("a follow-up on a pool alias");
  const done = written(() => writeQuotaHold(holdTarget(call, host, env, held), hold, env));
  saveArchiveCache(host.pending, env.env);
  return handled(4, [
    ...held.advisories,
    ...surfaceLines(call.surfaceRule),
    ...hold.notes,
    done.line,
    ...hold.tail,
    ...done.gateNotes,
    action(`${hold.until}; ${FOLLOWUP[done.status]}`),
  ]);
}
