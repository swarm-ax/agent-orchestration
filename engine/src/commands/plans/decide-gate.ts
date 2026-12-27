import { resolve } from "node:path";

import type { PyJson } from "../landing/forge/py-json.ts";
import { indexedLedger, prepareCommandGate } from "../ledger/command-gate.ts";
import { gateDigest, gateLabel } from "../ledger/gate-rows.ts";
import { planRepo } from "./plan-fields.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";

/** Prepare on the locked plan read, then record after releasing the Items lock, as Python does. */
export function decisionGate(
  env: PlansEnv,
  item: string,
  now: string,
  fallback: string | undefined,
): { prepare: (plan: Plan, owner: string) => void; record: () => string[] } {
  const scope = { ...env, assetsPath: resolve(env.cwd, env.assetsPath) };
  const ledger = indexedLedger(scope);
  let record = (): string[] => [];
  return {
    prepare: (plan: Plan, owner: string): void => {
      if (ledger === undefined) return;
      const label = `${gateDigest([plan.path, null]).slice(0, 12)}:${gateLabel(item)}`;
      record = prepareCommandGate(scope, ledger, {
        gate: "decide",
        label,
        now,
        root: env.repoRoot,
        repo: planRepo(plan, fallback),
        inputs: new Map<string, PyJson>([
          ["owner", owner],
          ["saved", true],
        ]),
      });
    },
    record: (): string[] => record(),
  };
}
