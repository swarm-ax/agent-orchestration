import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import { unverified } from "../commands/ledger/attempt.ts";
import type { Row } from "../commands/review/projection.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { rowToPyObject } from "./dispatch-ledger.ts";
import type { DispatchSettings } from "./settings-hold.ts";
import type { Slot, Stop } from "./verdict-range.ts";
import type { DispatchRole } from "./verdict-role.ts";
import type { BoundGuard } from "./verdict-state.ts";
import type { Subject } from "./verdict-subject.ts";

export type Plan = {
  role: DispatchRole;
  now: string;
  subject: Pick<Subject, "repo" | "ref" | "identity">;
  receipt: PyObject | null;
  settings: DispatchSettings;
  resolution?: string | null | undefined;
  run: string;
  worker?: string | undefined;
  adopted?: string | undefined;
  harness: string;
  /** The final review this dispatch claims. */
  slot: Slot | undefined;
  /** The bound `review-cap` claim row for a final review, when claiming an unbound slot. */
  claim?: Row | undefined;
  /** Why the slot refuses this dispatch, answered under the reviews lock. */
  stop?: Stop | undefined;
  /** The turn already holds its corrected-cycle reservation: Python records no check row. */
  replayed?: boolean | undefined;
  /** The reader whose identity comparison produces an advisory and marks both rows. */
  shadow: "cap" | "dispatch" | undefined;
  /** Set when replaying a receipt already bound to this turn. */
  bound?: BoundGuard | undefined;
  /** The `t3` observation advisory for an `unverified` verdict. */
  advisory?: string;
};

export const shadowMark = (
  reader: NonNullable<Plan["shadow"]>,
): { reader: string; current: string; shadow: string } => ({
  reader,
  current: reader === "cap" ? "distinct" : "same",
  shadow: "unresolved",
});

/** The `ref_shadow` mark of a parsed row. */
export function markShadow(
  row: Map<string, PyJson>,
  reader: NonNullable<Plan["shadow"]> = "cap",
): void {
  const mark = shadowMark(reader);
  const shadow = new Map<string, PyJson>([
    ["reader", mark.reader],
    ["current", mark.current],
    ["shadow", mark.shadow],
  ]);
  row.set("ref_shadow", [shadow]);
}

export function inheritLegacyCapIdentity(claim: Map<string, PyJson>): void {
  if (!claim.has("ref_identity")) claim.set("ref_identity", rowToPyObject(unverified("")));
}

/** Built on the parsed receipt, so that its floats stay floats. */
export function boundRow(plan: Plan): Row {
  const { receipt, subject, now, settings, run, worker, shadow } = plan;
  if (receipt === null) throw new Error("no receipt to bind");
  const { provider, model, effort, executed, requested, missing } = settings;
  const isOk = settings.off !== true && missing.length === 0;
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
    ref: cleanRef(subject.ref),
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
    ref_identity:
      shadow === "dispatch" && !receipt.has("ref_identity")
        ? rowToPyObject(unverified(""))
        : receipt.get("ref_identity"),
    ...(isOk && run !== ""
      ? { effective: `${provider}:${model}@${effort}`, effective_service_tier: "default" }
      : {}),
    ...(worker === undefined ? {} : { worker }),
    ...(executed === null ? {} : { executed_model: executed }),
  };
  for (const [key, item] of Object.entries(bound)) row.set(key, item as PyJson);
  // The receipt's rows hold `Map`s: the native binary cannot put a typed object in one.
  if (shadow !== undefined) markShadow(row, shadow);
  return row as unknown as Row;
}

export function checkRow(plan: Plan): Row {
  const { subject, settings, now, run, harness, shadow } = plan;
  const { provider, model, effort, executed, missing } = settings;
  const { hold } = settings;
  const isOk = hold === undefined && missing.length === 0;
  return {
    event: "dispatch-check",
    ts: now,
    repo: subject.repo,
    ref: cleanRef(subject.ref),
    result: hold === undefined ? (isOk ? "ok" : "unverified") : "mismatch",
    mismatches: hold?.mismatches ?? [],
    missing: [...missing],
    ...(isOk && run !== ""
      ? {
          run_id: run,
          effective: `${provider}:${model}@${effort}`,
          ...(plan.bound?.legacy === true ? {} : { exact_run: true }),
          ...(executed === null || plan.receipt === null ? {} : { executed_model: executed }),
        }
      : {}),
    ...(["unknown", "unverified"].includes(harness.toLowerCase()) ? {} : { harness }),
    provider,
    provider_instance: provider,
    ref_identity: subject.identity,
    ...(shadow === undefined ? {} : { ref_shadow: [shadowMark(shadow)] }),
  };
}
