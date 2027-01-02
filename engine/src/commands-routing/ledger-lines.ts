// The lines a reviewer `select` takes from follow-ups: cut 4.
import { preference } from "../core/assets.ts";
import type { YamlMap } from "../core/yaml.ts";
import { nonIterableFollowups, staleNote } from "../outcomes/followups.ts";
import { pythonRegex } from "../parity/regex.ts";
import { Defer } from "../reviewer-selection/text.ts";
import type { SelectHost } from "./select-host.ts";
import type { RoutingEnv } from "./types.ts";
import { deferNow } from "./types.ts";

/** An `until` that names a reset rather than a time (`APPROVAL_RESET`, or `next-reset`). */
const RESET = pythonRegex(String.raw`^(?:next-reset|reset(?::[A-Za-z0-9][A-Za-z0-9_-]*)?)\Z`);

/** `pending_approval_notes` ranks again for each unbound approval of this kind. */
function pendingApproval(assets: YamlMap): boolean {
  for (const key of ["approved_emergency", "approved_fast"]) {
    const entries = preference(assets, key);
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!(entry instanceof Map) || entry.has("bound")) continue;
      const until = entry.get("until");
      if (typeof until === "string" && RESET.test(until)) return true;
    }
  }
  return false;
}

/**
 * `selection_notes` after the ranked offer's own advisories, which are the pick's notes. Python's
 * reviewer path never reaches `_due_lines` (only the implementer paths do), so nothing is due.
 */
export function ledgerLines(
  host: Pick<SelectHost, "assets" | "now">,
  advisoryOnly = false,
): string[] {
  if (advisoryOnly && nonIterableFollowups(host.assets.get("followups")))
    return ["advisory: reminder unavailable; retry on the next run"];
  let note: string | undefined;
  try {
    note = staleNote(host.assets, host.now);
  } catch (error) {
    if (error instanceof Defer) return deferNow(`ledger lines: ${error.message}`);
    throw error;
  }
  if (pendingApproval(host.assets)) deferNow("ledger lines: a pending approval");
  return note === undefined ? [] : [note];
}

/** Stale follow-up note for the direct route, which never stamps undated entries. */
export function directStaleNote(assets: YamlMap, env: RoutingEnv): string | undefined {
  const now = {
    ms: env.clock?.ms ?? Date.now(),
    offsetMinutes: env.clock?.offsetMinutes ?? -new Date().getTimezoneOffset(),
  };
  return staleNote(assets, now, false);
}
