// Fixed deadlines are refreshed before sampling. Reset grants need the post-sample view.
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { emergencyTarget } from "../../reviewer-selection/emergency-grants.ts";
import { approvalStamp } from "../ops/check-approval-scopes.ts";
import { deferNow } from "../shared/result.ts";
import { writeApprovalLists } from "./approvals-edit.ts";
import type { probeClock } from "./probe-clock.ts";
import { backstopReached, bindResets, type PendingGrant, type PendingList } from "./probe-reset.ts";
import type { ProbeEmit } from "./probe-sample-helpers.ts";
import { updateTopUpdated } from "./provider-edit.ts";

const LISTS = ["approved_emergency", "approved_fast"] as const;
export const POOL_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const APPROVAL_RESET = pythonRegex(
  String.raw`^(?:next-reset|reset(?::[A-Za-z0-9][A-Za-z0-9_-]*)?)\Z`,
);
const ISO_START = pythonRegex(String.raw`^[0-9]{4}`);
const DATE = String.raw`[0-9]{4}-[0-9]{2}-[0-9]{2}`;
const HOUR = String.raw`(?:[01][0-9]|2[0-3])`;
const CLOCK = String.raw`[TX ]${HOUR}:[0-5][0-9](?::[0-5][0-9](?:[.,][0-9]+)?)?`;
const NAIVE = pythonRegex(String.raw`^${DATE}(?:${CLOCK})?\Z`);
const ZONE = String.raw`(?:Z|[+-]${HOUR}(?:[0-5][0-9]|:[0-5][0-9](?::[0-5][0-9])?)?)`;
const BASIC = String.raw`[0-9]{8}T${HOUR}[0-5][0-9][0-5][0-9]`;
const OFFSET = pythonRegex(String.raw`^(?:${DATE}${CLOCK}|${BASIC})${ZONE}\Z`);
const CONDITION_VALUES = new Map([
  ["complexity", ["trivial", "standard", "hard", "frontier"]],
  ["risk", ["low", "medium", "high"]],
  ["role", ["implementer", "reviewer", "orchestrator"]],
]);

function validCondition(key: string, value: YamlValue): boolean {
  if (key === "min_headroom") return typeof value === "number" && value >= 0 && value <= 100;
  const choices = CONDITION_VALUES.get(key);
  return (
    choices !== undefined &&
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && choices.includes(item))
  );
}

/** Whether Python accepts every key but the target and deadline, which their own readers check. */
export function validFields(entry: YamlMap, fast: boolean): boolean {
  for (const [key, value] of Array.from(entry)) {
    if (key === "target" || key === "until") continue;
    if (entry.get("until") === "next-reset" && (key === "bound" || key === "backstop")) continue;
    if (key === "tier" && fast && (value === "fast" || value === "ultrafast")) continue;
    if (
      key === "when" &&
      value instanceof Map &&
      [...value].every(([k, v]) => validCondition(k, v))
    )
      continue;
    return false;
  }
  return true;
}

export function invalidReset(entry: YamlMap): boolean {
  if (entry.get("until") !== "next-reset") return false;
  const bound = entry.get("bound");
  const backstop = entry.get("backstop");
  return (
    (Array.isArray(bound) && bound.length === 0) ||
    (typeof backstop === "string" && NAIVE.test(backstop))
  );
}

export function approvalDeadline(
  until: YamlValue | undefined,
): { micros: bigint; iso: string } | undefined {
  // Python's approval parser requires an offset. Naive dates and non-string values are invalid.
  if (typeof until !== "string" || NAIVE.test(until)) return undefined;
  if (!OFFSET.test(until)) {
    // Every other text Python reads as a timestamp starts with a four-digit year.
    if (ISO_START.test(until)) deferNow("approval deadline needs Python");
    return undefined;
  }
  return approvalStamp(until);
}

type ApprovalPlan = {
  notices: string[];
  resets: boolean;
  apply: (lines: string[]) => string[];
  bind: (lines: string[], observed: ReadonlySet<string>, notes: ProbeEmit[]) => string[];
};

export function planProbeApprovals(
  assets: YamlMap,
  catalog: YamlMap,
  clock: ReturnType<typeof probeClock>,
  preserveFast: (target: string) => boolean,
): ApprovalPlan {
  const updates = new Map<string, YamlValue[]>();
  const pending = new Map<string, PendingList>();
  const notices: string[] = [];
  let emergency: ReturnType<typeof emergencyTarget> | undefined;
  function validTarget(target: YamlValue | undefined, fast: boolean): target is string {
    if (typeof target !== "string") return false;
    if (fast) return POOL_ID.test(target);
    emergency ??= emergencyTarget(catalog);
    return emergency.valid(target);
  }
  for (const key of LISTS) {
    const list = preference(assets, key);
    if (!Array.isArray(list)) continue;
    const fast = key === "approved_fast";
    const grants = new Map<number, PendingGrant>();
    const keep: YamlValue[] = [];
    const retain = (entry: YamlValue): boolean => {
      if (!(entry instanceof Map) || !entry.has("until")) return true;
      const until = entry.get("until");
      const deadline = approvalDeadline(until);
      const reset = typeof until === "string" && APPROVAL_RESET.test(until);
      if (!reset && (deadline === undefined || deadline.micros > clock.micros)) return true;
      if (invalidReset(entry)) return true;
      const target = entry.get("target");
      if (!validFields(entry, fast) || !validTarget(target, fast)) {
        if (reset) deferNow("unsupported reset approval");
        return true;
      }
      if (reset) {
        if (until === "next-reset" && backstopReached(entry, clock)) {
          notices.push(
            `advisory: grant ${target} ended at backstop ${entry.get("backstop") as string}`,
          );
          return false;
        }
        grants.set(keep.length, {
          entry,
          target,
          model: fast ? undefined : emergency?.model(target),
          until,
        });
        return true;
      }
      if (!deadline || (fast && preserveFast(target))) return true;
      notices.push(`expired approval: ${key} ${target} (until ${deadline.iso})`);
      return false;
    };
    for (const entry of list) if (retain(entry)) keep.push(entry);
    if (keep.length !== list.length) updates.set(key, keep);
    if (grants.size) pending.set(key, { keep, grants });
  }
  return {
    notices,
    resets: pending.size > 0,
    apply: (lines: string[]): string[] => {
      if (pending.size) {
        const preview = new Map<string, YamlValue[]>();
        for (const [key, list] of Array.from(pending)) preview.set(key, list.keep);
        writeApprovalLists(lines, preview);
      }
      return updates.size
        ? updateTopUpdated(writeApprovalLists(lines, updates), clock.seconds)
        : lines;
    },
    bind: (lines, observed, notes): string[] =>
      bindResets(pending, lines, catalog, observed, clock, notes),
  };
}
