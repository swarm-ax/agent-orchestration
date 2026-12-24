import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import type { Row } from "../commands/review/projection.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { verified } from "./verdict-settings.ts";
import type { Subject } from "./verdict-subject.ts";

const TELEMETRY = ["idempotency_key", "task_shape", "quota_reason_mask"];

export type Plan = {
  now: string;
  subject: Subject;
  receipt: PyObject;
  settings: ReturnType<typeof verified>;
  run: string;
  harness: string;
};

/** Built on the parsed receipt, so that its floats stay floats. */
export function boundRow({ receipt, now, settings, run }: Plan): Row {
  const { provider, model, effort, tier } = settings.reported;
  const { executed } = settings;
  const row = new Map([...receipt].filter(([key]) => !TELEMETRY.includes(key)));
  const bound = {
    event: "select",
    ts: now,
    ref: cleanRef(receipt.get("ref") as string),
    worker_run: run,
    exact_run: true,
    requested: receipt.get("rung"),
    provider,
    model,
    effort,
    verified: true,
    provider_instance: provider,
    ref_identity: receipt.get("ref_identity"),
    effective: `${provider}:${model}@${effort}`,
    effective_service_tier: tier,
    ...(executed === null ? {} : { executed_model: executed }),
  };
  for (const [key, item] of Object.entries(bound)) row.set(key, item as PyJson);
  return row as unknown as Row;
}

export function checkRow({ subject, settings, now, run, harness }: Plan): Row {
  const { provider, model, effort } = settings.reported;
  const { executed } = settings;
  return {
    event: "dispatch-check",
    ts: now,
    repo: subject.repo,
    ref: cleanRef(subject.ref),
    result: "ok",
    mismatches: [],
    missing: [],
    run_id: run,
    effective: `${provider}:${model}@${effort}`,
    exact_run: true,
    ...(executed === null ? {} : { executed_model: executed }),
    ...(["unknown", "unverified"].includes(harness.toLowerCase()) ? {} : { harness }),
    provider: settings.expected.provider,
    provider_instance: settings.expected.provider,
    ref_identity: subject.identity,
  };
}
