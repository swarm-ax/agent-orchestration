import { resolve } from "node:path";

import type { PyJson } from "../landing/forge/py-json.ts";
import { prepareCommandGate } from "../ledger/command-gate.ts";
import { gateDigest, gateLabel } from "../ledger/gate-rows.ts";
import { planRepo } from "./plan-fields.ts";
import type { Edit, Plan, PlansEnv } from "./plan-file.ts";
import type { itemHost } from "./read-host.ts";

/** Validate the same index under its lock before committing the plan and resolving the hold. */
export function decisionGate(
  env: PlansEnv,
  { gateLedger, defaultRepo }: ReturnType<typeof itemHost>,
  item: string,
  preciseNow: string | undefined,
): ((plan: Plan, owner: string) => NonNullable<Edit["commit"]>) | undefined {
  if (gateLedger === undefined) return undefined;
  const scope = { ...env, assetsPath: resolve(env.cwd, env.assetsPath) };
  return (plan, owner) => {
    const repo = planRepo(plan, defaultRepo);
    const record = prepareCommandGate(scope, gateLedger, {
      gate: "decide",
      label: `${gateDigest([plan.path, null]).slice(0, 12)}:${gateLabel(item)}`,
      now: "",
      ...(preciseNow === undefined ? {} : { preciseNow }),
      root: env.repoRoot,
      ...(repo === undefined ? {} : { repo }),
      inputs: new Map<string, PyJson>([
        ["owner", owner],
        ["saved", true],
      ]),
    });
    return (write) => {
      let result!: ReturnType<typeof write>;
      const notes = record(() => {
        result = write();
        return result.status === "handled" && result.exitCode === 0;
      });
      if (result.status === "handled" && notes.length !== 0)
        return { ...result, stdout: notes.join("\n") + "\n" + result.stdout };
      return result;
    };
  };
}
