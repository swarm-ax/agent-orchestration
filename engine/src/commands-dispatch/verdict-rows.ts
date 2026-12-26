import type { selectAncestors } from "../commands-routing/select-ancestors.ts";
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import type { Row } from "../commands/review/projection.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { BudgetOptions } from "./verdict-holds.ts";
import type { Slot } from "./verdict-range.ts";
import type { verified } from "./verdict-settings.ts";
import type { BoundGuard, WorkerRole } from "./verdict-state.ts";
import type { Subject } from "./verdict-subject.ts";

export type Plan = {
  ancestry?: ReturnType<typeof selectAncestors>;
  role: WorkerRole;
  now: string;
  subject: Subject;
  receipt: PyObject;
  settings: ReturnType<typeof verified>;
  run: string;
  worker?: string;
  harness: string;
  budget: BudgetOptions;
  /** The final review this dispatch claims. */
  slot: Slot | undefined;
  /** Another repository's round shares the number: Python says so and marks both rows. */
  shadowed: boolean;
  /** Set when replaying a receipt already bound to this turn. */
  bound?: BoundGuard;
  /** The `t3` observation advisory for an `unverified` verdict. */
  advisory?: string;
};

const SHADOW = { reader: "cap", current: "distinct", shadow: "unresolved" };

/** The `ref_shadow` mark of a parsed row. */
export function markShadow(row: Map<string, PyJson>): void {
  const shadow = new Map<string, PyJson>([
    ["reader", SHADOW.reader],
    ["current", SHADOW.current],
    ["shadow", SHADOW.shadow],
  ]);
  row.set("ref_shadow", [shadow]);
}

/** Built on the parsed receipt, so that its floats stay floats. */
export function boundRow({ receipt, now, settings, run, worker, shadowed }: Plan): Row {
  const { provider, model, effort, executed, requested, missing } = settings;
  const isOk = missing.length === 0;
  const writtenProvider = isOk ? provider : requested.provider;
  const writtenModel = isOk ? model : requested.model;
  const writtenEffort = isOk ? effort : requested.effort;
  const row = new Map(
    [...receipt].filter(
      ([key]) => !["idempotency_key", "task_shape", "quota_reason_mask"].includes(key),
    ),
  );
  const bound: Record<string, unknown> = {
    event: "select",
    ts: now,
    ref: cleanRef(receipt.get("ref") as string),
    worker_run: run,
    exact_run: true,
    requested: receipt.get("rung"),
    provider: writtenProvider,
    model: writtenModel,
    effort: writtenEffort,
    verified: isOk,
    provider_instance: isOk
      ? provider
      : receipt.has("provider_instance")
        ? receipt.get("provider_instance")
        : writtenProvider,
    ref_identity: receipt.get("ref_identity"),
    ...(isOk
      ? { effective: `${provider}:${model}@${effort}`, effective_service_tier: "default" }
      : {}),
    ...(worker === undefined ? {} : { worker }),
    ...(executed === null ? {} : { executed_model: executed }),
  };
  for (const [key, item] of Object.entries(bound)) row.set(key, item as PyJson);
  // The receipt's rows hold `Map`s: the native binary cannot put a typed object in one.
  if (shadowed) markShadow(row);
  return row as unknown as Row;
}

export function checkRow(plan: Plan): Row {
  const { subject, settings, now, run, harness, shadowed } = plan;
  const { provider, model, effort, executed, missing } = settings;
  const isOk = missing.length === 0;
  return {
    event: "dispatch-check",
    ts: now,
    repo: subject.repo,
    ref: cleanRef(subject.ref),
    result: isOk ? "ok" : "unverified",
    mismatches: [],
    missing: [...missing],
    ...(isOk
      ? {
          run_id: run,
          effective: `${provider}:${model}@${effort}`,
          exact_run: true,
          ...(executed === null ? {} : { executed_model: executed }),
        }
      : {}),
    ...(["unknown", "unverified"].includes(harness.toLowerCase()) ? {} : { harness }),
    provider,
    provider_instance: provider,
    ref_identity: subject.identity,
    ...(shadowed ? { ref_shadow: [SHADOW] } : {}),
  };
}
