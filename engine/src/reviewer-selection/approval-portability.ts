// orch_approvals._timestamp replaces a terminal Z before calling datetime.fromisoformat.
// Python 3.10 and later agree on this extended calendar and clock grammar. Keep calendar
// validation in the existing readers, including the diagnostics for impossible dates.
import { preference } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { approvalInstant } from "./quota.ts";
import { Defer } from "./text.ts";

const DATE = String.raw`[0-9]{4}-[0-9]{2}-[0-9]{2}`;
const HOUR = String.raw`(?:[01][0-9]|2[0-3])`;
// Hour 24 can roll forward on newer interpreters. Larger hours are invalid everywhere.
const CLOCK = String.raw`[TX ](?!24)[0-9]{2}(?::[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{3}(?:[0-9]{3})?)?)?)?`;
const ZONE = String.raw`(?:Z|[+-]${HOUR}:[0-5][0-9](?::[0-5][0-9])?)`;
const COMMON = pythonRegex(String.raw`^${DATE}${CLOCK}${ZONE}\Z`);
const NAIVE = pythonRegex(String.raw`^${DATE}(?:${CLOCK})?\Z`);
// Python 3.10 can read a fraction after an hour or minute without seconds.
// A rejected native parse alone cannot rule out a zoned timestamp.
const ZONED_CLOCK = pythonRegex(String.raw`[0-9](?:Z|[+-][0-9:.,]+)\Z`);
const ISO_START = pythonRegex(String.raw`^[0-9]{4}`);

/** Keep reset directives and zone-free dates on their existing validation paths. */
export function portableDeadline(value: YamlValue | undefined): value is string {
  if (typeof value !== "string" || !ISO_START.test(value) || NAIVE.test(value)) return false;
  if (COMMON.test(value)) return true;
  if (!ZONED_CLOCK.test(value) && approvalInstant(value) === undefined) return false;
  throw new Defer("approval deadline needs Python");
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
