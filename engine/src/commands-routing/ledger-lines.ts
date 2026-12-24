// The lines a reviewer `select` takes from follow-ups: cut 4.
import { preference } from "../core/assets.ts";
import type { YamlMap } from "../core/yaml.ts";
import { staleNote } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import type { SelectHost } from "./select-host.ts";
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
  _call: object,
  host: Pick<SelectHost, "assets" | "now">,
  _pick: object,
): { due: string[]; selection: string[] } {
  let note: string | undefined;
  try {
    note = staleNote(host.assets, host.now);
  } catch (error) {
    return deferNow(`ledger lines: ${error instanceof Error ? error.message : "unread state"}`);
  }
  if (pendingApproval(host.assets)) deferNow("ledger lines: a pending approval");
  return { due: [], selection: note === undefined ? [] : [note] };
}
