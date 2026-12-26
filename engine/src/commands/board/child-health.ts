// `child_health_settings` and `discover_children` of orch_child_health.py, and the entry `board --mine`
// and `tick --mine` share; it runs before any lock or write.
import { preference } from "../../core/assets.ts";
import type { Policy } from "../../core/policy.ts";
import { openPolicy } from "../../host/policy.ts";
import type { AssetsView } from "../../host/types.ts";
import { typed } from "../review/round-policy.ts";
import { checkoutRoot } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import type { Plan, StatePrefixes } from "./board-plans.ts";
import { isDone } from "./child-plans.ts";
import {
  summarize,
  type ChildHealthConfig,
  type ChildHealthResult,
  type Evidence,
} from "./child-summary.ts";

const DEFAULTS = {
  window_hours: 24,
  cap_closures: 2,
  repeat_friction: 2,
  escalations: 2,
} as const;

type ChildHealthOptions = {
  assets?: AssetsView | undefined;
  policy?: Policy | undefined;
  folded?: StatePrefixes | undefined;
  evidence?: () => Evidence;
};

const positive = (value: unknown): boolean =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2 ** 31 - 1;

function validChildHealth(value: unknown): boolean {
  if (value === "off") return true;
  if (!(value instanceof Map)) return false;
  return [...value].every(
    ([key, item]) => positive(item) && (key !== "repeat_friction" || Number(item) >= 2),
  );
}

/** `Supervision.child_health` as Python keeps it: an invalid option drops the whole field. */
function projectChildHealth(policy: Policy | undefined): unknown {
  if (policy === undefined) return undefined;
  if (policy.invalidFields.has("Supervision")) deferNow("Supervision policy needs Python");
  const raw = policy.fields.get("Supervision");
  const options = raw === undefined ? undefined : typed("Supervision", raw)?.[0];
  if (options === undefined) return undefined;
  const progress = options.get("report_progress");
  if (progress !== undefined && progress !== "on-state-change" && progress !== "always")
    return undefined;
  const value = options.get("child_health");
  return value !== undefined && validChildHealth(value) ? value : undefined;
}

/** `child_health_settings(assets, policy)`: `null` when disabled (`"off"`), else validated config. */
function childHealthSettings(assets?: AssetsView, policy?: Policy): ChildHealthConfig | null {
  let value: unknown =
    assets === undefined ? undefined : preference(assets.raw, "supervision.child_health");
  const project = projectChildHealth(policy);
  if (project === "off") return null;
  if (project instanceof Map) value = new Map([...(value instanceof Map ? value : []), ...project]);
  if (value === "off") return null;
  const map = value instanceof Map ? value : new Map();
  const picked = Object.entries(DEFAULTS).map(([key, fallback]) => {
    const v: unknown = map.get(key);
    const valid = positive(v) && (key !== "repeat_friction" || Number(v) >= 2);
    return [key, valid ? Number(v) : fallback];
  });
  return Object.fromEntries(picked) as ChildHealthConfig;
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

export const checkoutPolicy = (cwd: string, env: NodeJS.ProcessEnv | undefined): Policy =>
  openPolicy(checkoutRoot(cwd, env));

export type ChildCheck = (
  planRecords: readonly Plan[],
  coordinator: string | undefined,
  now: string,
) => ChildHealthResult;

export function childHealth(
  planRecords: readonly Plan[],
  coordinator: string | undefined,
  options: ChildHealthOptions = {},
): ChildHealthResult {
  const none = { lines: [], action: null };
  if (coordinator === undefined || coordinator === "") return none;
  const config = childHealthSettings(options.assets, options.policy);
  if (config === null) return none;
  const children = discoverChildren(planRecords, coordinator, options.folded);
  if (children.length === 0) return none;
  if (options.policy?.fields.has("Board") === true)
    deferNow("repository policy overrides the board");
  const evidence = options.evidence?.() ?? deferNow("child health needs its ledger");
  return summarize(children, config, options.assets, options.folded, evidence);
}
