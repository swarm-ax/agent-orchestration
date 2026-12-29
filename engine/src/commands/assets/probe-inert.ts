// When approval grants and follow-ups cannot change what `probe` writes or prints (#618 O3).
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseTime } from "../../reviewer-selection/quota.ts";
import { deferNow } from "../shared/result.ts";
import { editFollowups } from "./followups-edit.ts";
import { stampUnseen } from "./followups-read.ts";

export { hasInvalidGroupValues } from "./probe-merge.ts";

const UTC = { ms: 0, offsetMinutes: 0 };
const DATES = ["recorded_at", "after", "seen_at"];
const LISTS = ["approved_emergency", "approved_fast"];
const OFFSET_STAMP = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:Z|[+-][0-9]{2}:[0-9]{2})\Z`,
);

// Python's refresh only rewrites an entry with an `until`, and keeps one whose deadline is ahead.
function keeps(entry: YamlValue, nowMs: number): boolean {
  if (!(entry instanceof Map) || !entry.has("until")) return true;
  const until = entry.get("until");
  if (typeof until !== "string" || !OFFSET_STAMP.test(until)) return false;
  return (parseTime(until, UTC) ?? 0) > nowMs;
}

function scopesInert(scope: YamlValue | undefined, nowMs: number): boolean {
  const prefs = scope instanceof Map ? scope.get("preferences") : undefined;
  if (!(prefs instanceof Map)) return true;
  return LISTS.every((key) => {
    const list = prefs.get(key);
    return !Array.isArray(list) || list.every((entry) => keeps(entry, nowMs));
  });
}

/** True when the approval refresh at `nowMs` leaves every global and harness grant as it is. */
export function approvalsInert(assets: YamlMap, nowMs: number): boolean {
  const harnesses = assets.get("harnesses");
  const scopes = harnesses instanceof Map ? [...harnesses.values()] : [];
  return [assets, ...scopes].every((scope) => scopesInert(scope, nowMs));
}

const isDated = (item: YamlMap): boolean =>
  DATES.some((key) => {
    const raw = item.get(key);
    return typeof raw === "string" && raw === strip(raw) && parseTime(raw, UTC) !== undefined;
  });

/**
 * Outside a harness Python lists follow-ups, so only a harness or `--available` run is native.
 * `stamps` admits entries without any date key; the caller must then write `seen_at`.
 */
export function checkFollowups(
  assets: YamlMap,
  harness: string | undefined,
  discovered: boolean,
  stamps = false,
): void {
  const items = assets.get("followups") ?? [];
  if (!Array.isArray(items)) deferNow("probe follow-ups need Python");
  for (const item of items) {
    if ((!discovered && harness === undefined) || !(item instanceof Map))
      deferNow("probe follow-ups need Python");
    if (!isDated(item) && !(stamps && DATES.every((key) => !item.has(key))))
      deferNow("probe follow-ups need Python");
  }
}

/** `_observe_followups`: give each undated entry `seen_at`, as part of the probe's one write. */
export function stampUndated(text: string, assets: YamlMap, nowIso: string): string {
  const items = assets.get("followups");
  if (!Array.isArray(items) || items.every((item) => !(item instanceof Map) || isDated(item)))
    return text;
  const edit = editFollowups(text, nowIso, (_assets, entries) => {
    stampUnseen(entries, nowIso);
  });
  if (edit.status !== "ok") deferNow("probe follow-ups need Python");
  return edit.changed ? edit.text : text;
}
