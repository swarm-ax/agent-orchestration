// orch_approvals._timestamp replaces a terminal Z before calling datetime.fromisoformat.
// Python 3.10 and later agree on this extended calendar and clock grammar. Keep calendar
// validation in the existing readers, including the diagnostics for impossible dates.
import { preference } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { approvalInstant, modernApproval } from "./quota.ts";
import { Defer } from "./text.ts";

// Python 3.10 allows a single Unicode separator, an extra ASCII byte after a
// whole clock, and exactly six fractional digits on an offset with seconds.
const DATE = String.raw`[0-9]{4}-[0-9]{2}-[0-9]{2}.`;
const PAIR = String.raw`[0-9]{2}`;
const HOUR = String.raw`(?:[01][0-9]|2[0-3])`;
const CLOCK = String.raw`${HOUR}(?::${PAIR})?`;
const FRACTION = String.raw`\.[0-9]{3}(?:[0-9]{3})?`;
const ZONE = String.raw`(?:Z|[+-]${PAIR}:${PAIR}(?::${PAIR}(?:\.[0-9]{6})?)?)`;
const WHOLE = String.raw`${CLOCK}(?::${PAIR})?[\0-\x7f]?`;
const FULL = String.raw`${HOUR}:${PAIR}:${PAIR}${FRACTION}`;
const EXTENDED = pythonRegex(String.raw`^${DATE}(?:${WHOLE}|${FULL})${ZONE}\Z`, "s");
const SHORT = pythonRegex(String.raw`^(${DATE}${CLOCK})${FRACTION}(${ZONE})\Z`, "s");
const EXTRA_Z = pythonRegex(String.raw`^(${DATE}${CLOCK}(?::${PAIR})?)Z(${ZONE})\Z`, "s");

/** 3.10 alone accepts fractions on shortened clocks and ignores a Z before
 * the offset. Remove that suffix to validate the calendar, clock and offset. */
function legacyOnly(value: string): boolean {
  const short = SHORT.exec(value) ?? EXTRA_Z.exec(value);
  return short !== null && approvalInstant(`${short[1]}${short[2]}`) !== undefined;
}

export function portableDeadline(value: YamlValue | undefined): value is string {
  if (typeof value !== "string") return false;
  const current = modernApproval(value);
  if (current ? !EXTENDED.test(value) : legacyOnly(value))
    throw new Defer("approval deadline needs Python");
  return current;
}

function checkEntry(entry: YamlValue): void {
  if (!(entry instanceof Map)) return;
  const until = entry.get("until");
  if (until !== "next-reset") {
    portableDeadline(until);
    return;
  }
  portableDeadline(entry.get("backstop"));
  const bound = entry.get("bound");
  if (Array.isArray(bound))
    for (const reading of bound)
      if (reading instanceof Map) portableDeadline(reading.get("resets_at"));
}

/** Inspect the original lists before ranking can discard a grant or a policy can end the call. */
export function requirePortableApprovals(assets: YamlMap): void {
  for (const key of ["approved_emergency", "approved_fast"]) {
    const entries = preference(assets, key);
    if (Array.isArray(entries)) for (const entry of entries) checkEntry(entry);
  }
}
