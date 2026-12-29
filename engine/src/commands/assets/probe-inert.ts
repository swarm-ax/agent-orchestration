// Admission and observation for follow-ups during probe (#618 O3).
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { strip } from "../../core/yaml.ts";
import { parseTime } from "../../reviewer-selection/quota.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow } from "../shared/result.ts";
import { editFollowups } from "./followups-edit.ts";
import { stampUnseen } from "./followups-read.ts";
import { displaySecond } from "./provider-edit.ts";

export { hasInvalidGroupValues } from "./probe-merge.ts";

export function probeHelpCommand(): string {
  return `python3 ${[skillFile("scripts/orch.py"), "probe", "--help"].map(shellQuote).join(" ")}`;
}

const UTC = { ms: 0, offsetMinutes: 0 };
const DATES = ["recorded_at", "after", "seen_at"];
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
export function stampUndated(
  text: string,
  assets: YamlMap,
  nowIso: string | (() => string),
): string {
  const items = assets.get("followups");
  if (!Array.isArray(items) || items.every((item) => !(item instanceof Map) || isDated(item)))
    return text;
  const iso = displaySecond(typeof nowIso === "string" ? nowIso : nowIso());
  const edit = editFollowups(text, iso, (_assets, entries) => {
    stampUnseen(entries, iso);
  });
  if (edit.status !== "ok") deferNow("probe follow-ups need Python");
  return edit.changed ? edit.text : text;
}
