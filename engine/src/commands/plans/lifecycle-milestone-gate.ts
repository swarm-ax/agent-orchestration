import { preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { openPolicy } from "../../host/policy.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import { prepareCommandGate } from "../ledger/command-gate.ts";
import { gateDigest, gateLabel } from "../ledger/gate-rows.ts";
import { GATE_RECORD_WARNING, precheckStrictGateIndex } from "../ledger/gate-state.ts";
import { deferOnUnsafeLock } from "../shared/lock-db.ts";
import { deferNow } from "../shared/result.ts";
import { planRepo } from "./plan-fields.ts";

type Env = Parameters<typeof openAssets>[0] & { repoRoot: string };

/** Reads `supervision.report_progress`; defers on policy overrides or non-standard values. */
export function progressAlways(env: Env, hasAssets: boolean): boolean {
  if (openPolicy(env.repoRoot).fields.has("Supervision"))
    deferNow("repository policy overrides Supervision options");
  if (!hasAssets) return false;
  const mode = preference(openAssets(env).raw, "supervision.report_progress");
  if (mode === undefined || mode === "on-state-change") return false;
  if (mode === "always") return true;
  return deferNow("supervision.report_progress needs Python");
}

const toPyJsonMap = (obj: Record<string, unknown>): Map<string, PyJson> => {
  const out = new Map<string, PyJson>();
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean")
      out.set(k, v);
    else if (typeof v === "object" && !Array.isArray(v))
      out.set(k, toPyJsonMap(v as Record<string, unknown>));
  }
  return out;
};

/**
 * Prepares a `milestone-conflict` gate hold read-only before any `mkdirSync` or lock open (#3000):
 * defers on unsafe lock sidecars or non-strict existing gate indexes.
 */
export function prepareConflictGate(
  env: Env,
  plan: Parameters<typeof planRepo>[0] & { path: string },
  defaultRepo: string | undefined,
  item: string,
  eventKey: string,
  eventRaw: Record<string, string>,
  fields: Record<string, string>,
  receipt: Record<string, unknown> | undefined,
  localNow: string,
): () => string[] {
  const slash = env.assetsPath.lastIndexOf("/");
  const dir = slash < 0 ? "." : slash === 0 ? "" : env.assetsPath.slice(0, slash);
  const ledger = `${dir}/ledger.jsonl`;
  const index = ledger + ".gates.json";
  deferOnUnsafeLock(index + ".lock.sqlite");
  deferOnUnsafeLock(ledger + ".write.lock.sqlite");
  try {
    precheckStrictGateIndex(index, () => {});
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code !== "string") throw error;
    deferNow("gate index is not a readable plain file");
  }
  const repo = planRepo(plan, defaultRepo);
  return prepareCommandGate(env, ledger, {
    gate: "item-lifecycle",
    label: gateDigest([plan.path, eventKey]).slice(0, 12) + ":" + gateLabel(item),
    root: env.cwd,
    now: "",
    preciseNow: localNow,
    ...(repo === undefined ? {} : { repo }),
    hold: { reason: "milestone-conflict" },
    inputs: new Map<string, PyJson>([
      ["event", toPyJsonMap(eventRaw)],
      ["fields", toPyJsonMap(fields)],
      ["receipt", receipt === undefined ? null : toPyJsonMap(receipt)],
    ]),
  });
}

export function runConflictGate(record: () => string[]): string[] {
  try {
    return record();
  } catch {
    return [GATE_RECORD_WARNING];
  }
}
