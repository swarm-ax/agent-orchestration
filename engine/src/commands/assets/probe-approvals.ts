// Fixed deadlines are refreshed before sampling. Reset grants need the post-sample view.
import { preference } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { loadCatalog } from "../../reviewer-selection/catalog.ts";
import { emergencyTarget } from "../../reviewer-selection/emergency-grants.ts";
import { skillFile } from "../../skill-dir.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../shared/result.ts";
import { writeApprovalLists } from "./approvals-edit.ts";
import { updateTopUpdated } from "./provider-edit.ts";

const LISTS = ["approved_emergency", "approved_fast"] as const;
type ListKey = (typeof LISTS)[number];
const POOL = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const DATE = String.raw`[0-9]{4}-[0-9]{2}-[0-9]{2}`;
const CLOCK = String.raw`[T ](?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?`;
const NAIVE = pythonRegex(String.raw`^${DATE}(?:${CLOCK})?\Z`);
const OFFSET = pythonRegex(String.raw`^${DATE}${CLOCK}(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`);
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

function validFields(entry: YamlMap, fast: boolean): boolean {
  for (const [key, value] of Array.from(entry)) {
    if (key === "target" || key === "until") continue;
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

function expiredDeadline(until: YamlValue | undefined, nowMs: number): string | undefined {
  // Python's approval parser requires an offset. Naive dates and non-string values are invalid.
  if (typeof until !== "string" || NAIVE.test(until)) return undefined;
  if (!OFFSET.test(until)) deferNow("approval deadline needs Python");
  const stamp = parseInstant(until);
  if (stamp === undefined || until.startsWith("0000")) return undefined;
  if (!Number.isSafeInteger(stamp.micros)) deferNow("approval deadline outside native time range");
  return stamp.micros / 1000 <= nowMs ? stamp.iso : undefined;
}

type ApprovalPlan = {
  notices: string[];
  changed: boolean;
  apply: (lines: string[], nowIso: string) => string[];
};

export function planProbeApprovals(
  assets: YamlMap,
  path: string,
  nowMs: number,
  options?: {
    readonly preserveFast?: ReadonlySet<string>;
    readonly resolvePool?: (assets: YamlMap, target: string) => string;
    readonly catalog?: YamlMap;
  },
): ApprovalPlan {
  const updates = new Map<string, YamlValue[]>();
  const notices: string[] = [];
  let emergency: ReturnType<typeof emergencyTarget> | undefined;
  function validTarget(key: ListKey, target: string): boolean {
    if (key === "approved_fast") return POOL.test(target);
    emergency ??= emergencyTarget(options?.catalog ?? loadCatalog(skillFile("catalog.yaml"), path));
    return emergency.valid(target);
  }
  for (const key of LISTS) {
    const list = preference(assets, key);
    if (!Array.isArray(list)) continue;
    const keep = list.filter((entry) => {
      if (!(entry instanceof Map) || !entry.has("until")) return true;
      const deadline = expiredDeadline(entry.get("until"), nowMs);
      if (deadline === undefined || !validFields(entry, key === "approved_fast")) return true;
      const target = entry.get("target");
      if (typeof target !== "string" || !validTarget(key, target)) return true;
      const pool = options?.resolvePool ? options.resolvePool(assets, target) : target;
      if (key === "approved_fast" && options?.preserveFast?.has(pool) === true) return true;
      notices.push(`expired approval: ${key} ${target} (until ${deadline})`);
      return false;
    });
    if (keep.length !== list.length) updates.set(key, keep);
  }
  return {
    notices,
    changed: updates.size > 0,
    apply: (lines: string[], nowIso: string): string[] =>
      updates.size ? updateTopUpdated(writeApprovalLists(lines, updates), nowIso) : lines,
  };
}
