// Child-health settings and child-plan discovery, matching `child_health_settings` and
// `discover_children` in `skills/agent-orchestration/scripts/orch_child_health.py`.
// Summarizing actual children (ledger scan, cap/friction/escalation aggregation) is step T3b and
// defers cleanly before any lock or write.
import { preference } from "../../core/assets.ts";
import type { Policy } from "../../core/policy.ts";
import type { YamlValue } from "../../core/yaml.ts";
import { openPolicy } from "../../host/policy.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkoutRoot } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { stateKind, type Plan, type StatePrefixes } from "./board-plans.ts";

const HECHO = pythonRegex(String.raw`^hecho(?:\W|$)`, "u");
const DEFAULTS = {
  window_hours: 24,
  cap_closures: 2,
  repeat_friction: 2,
  escalations: 2,
} as const;

type ChildHealthConfig = {
  window_hours: number;
  cap_closures: number;
  repeat_friction: number;
  escalations: number;
};

type ChildHealthOptions = {
  assets?: AssetsView | undefined;
  policy?: Policy | undefined;
  folded?: StatePrefixes | undefined;
};

type ChildHealthResult = {
  lines: string[];
  action: string | null;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function yamlMapToRecord(value: YamlValue | undefined): Record<string, unknown> {
  if (!(value instanceof Map)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, entry] of value) {
    if (typeof key === "string") out[key] = entry;
  }
  return out;
}

function projectChildHealth(policy: Policy | undefined): unknown {
  if (policy === undefined) return undefined;
  if (policy.invalidFields.has("Supervision")) deferNow("Supervision policy needs Python");
  const raw = policy.fields.get("Supervision");
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    deferNow("Supervision policy needs Python");
  }
  if (!isPlainRecord(parsed)) deferNow("Supervision policy needs Python");
  // Python drops the whole field, `child_health` included, when another known option is invalid.
  const progress = parsed.report_progress;
  if (progress !== undefined && progress !== "on-state-change" && progress !== "always")
    deferNow("Supervision policy needs Python");
  return parsed.child_health;
}

/** `child_health_settings(assets, policy)`: `null` when disabled (`"off"`), else validated config. */
function childHealthSettings(assets?: AssetsView, policy?: Policy): ChildHealthConfig | null {
  let value: unknown =
    assets === undefined ? undefined : preference(assets.raw, "supervision.child_health");
  const project = projectChildHealth(policy);
  if (project === "off") return null;
  if (isPlainRecord(project)) {
    value = { ...yamlMapToRecord(value as YamlValue | undefined), ...project };
  } else if (project !== undefined) {
    deferNow("Supervision policy needs Python");
  }
  if (value === "off") return null;
  const map = isPlainRecord(value) ? value : yamlMapToRecord(value as YamlValue | undefined);
  const pick = (key: keyof ChildHealthConfig): number => {
    const v = map[key];
    return isPositiveInt(v) && (key !== "repeat_friction" || v >= 2) ? v : DEFAULTS[key];
  };
  return {
    window_hours: pick("window_hours"),
    cap_closures: pick("cap_closures"),
    repeat_friction: pick("repeat_friction"),
    escalations: pick("escalations"),
  };
}

function isDone(state: string, folded: StatePrefixes | undefined): boolean {
  return stateKind(state, folded) === "done" || HECHO.test(state.toLowerCase().trim());
}

/** `discover_children(planRecords, coordinator, folded)`: child plans owned by another thread. */
function discoverChildren(
  planRecords: readonly Plan[],
  coordinator: string | undefined,
  folded?: StatePrefixes,
): Plan[] {
  if (coordinator === undefined || coordinator === "") return [];
  const plans = planRecords.filter((plan) => plan.span && plan.owner !== null && plan.owner !== "");
  const delegated = new Set<string>();
  for (const plan of plans) {
    if (plan.owner !== coordinator) continue;
    for (const row of plan.rows ?? []) {
      if (isDone(row.state, folded)) continue;
      for (const thread of row.threads) delegated.add(thread);
    }
  }
  return plans.filter(
    (plan) =>
      plan.owner !== coordinator &&
      (plan.reportsTo === coordinator || (plan.owner !== null && delegated.has(plan.owner))),
  );
}

/** The repository policy of the call's checkout. */
export const checkoutPolicy = (cwd: string, env: NodeJS.ProcessEnv | undefined): Policy =>
  openPolicy(checkoutRoot(cwd, env));

/** The check `tickHost` binds to its assets and policy. */
export type ChildCheck = (
  planRecords: readonly Plan[],
  coordinator: string | undefined,
) => ChildHealthResult;

/**
 * Shared child-health entry point for `board --mine` and `tick --mine`.
 * Returns `{ lines: [], action: null }` when disabled or when the coordinator has no children;
 * defers cleanly when children exist (T3b).
 */
export function childHealth(
  planRecords: readonly Plan[],
  coordinator: string | undefined,
  options: ChildHealthOptions = {},
): ChildHealthResult {
  if (coordinator === undefined || coordinator === "") return { lines: [], action: null };
  const config = childHealthSettings(options.assets, options.policy);
  if (config === null) return { lines: [], action: null };
  const children = discoverChildren(planRecords, coordinator, options.folded);
  if (children.length === 0) return { lines: [], action: null };
  return deferNow("child health needs Python");
}
