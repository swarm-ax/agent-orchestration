import { precheckGate } from "../../commands-routing/defer-gate-io.ts";
import { deferGatePorts } from "../../commands-routing/defer-gate-ports.ts";
import type { HostInput } from "../../host/types.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import { localStamp } from "./clock.ts";
import { gateContext } from "./gate-context.ts";
import { gateDigest, instant } from "./gate-rows.ts";
import { recordGate, type Gate, type Hold } from "./gate-state.ts";

export { flagStamp } from "./clock.ts";
export { indexedLedger } from "./gate-context.ts";

type Decision = Pick<Gate, "gate" | "label" | "manual"> & {
  inputs: PyJson;
  now?: string;
  root: string;
  repo?: string | undefined;
  grants?: ReadonlyMap<string, PyJson>;
  hold?: Hold;
};

export function prepareCommandGate(
  scope: HostInput,
  ledger: string,
  decision: Decision,
): () => string[] {
  const { assets, env, repo } = gateContext(scope, decision.root, decision.repo);
  const now = () => {
    const at = new Date();
    const local = localStamp(at);
    const value =
      decision.now ?? local.slice(0, 19) + at.toISOString().slice(19, 23) + local.slice(-6);
    return {
      stamp: value.slice(0, 19) + value.slice(-6),
      micros: instant(value)?.micros ?? deferNow("cannot parse gate timestamp"),
    };
  };
  precheckGate({ env, ledger, assets, ref: decision.label ?? "", repo }, now().stamp, true);
  const inputDigest = decision.inputs === null ? {} : { inputDigest: gateDigest(decision.inputs) };
  return () => {
    const notes: string[] = [];
    try {
      recordGate(
        { ...deferGatePorts(ledger, assets, env, notes), plainIndex: true },
        {
          gate: decision.gate,
          label: decision.label,
          repo: () => repo,
          now,
          inputs: () => null,
          ...inputDigest,
          retryAfter: null,
          grants: new Map(decision.grants),
          ...(decision.manual === undefined ? {} : { manual: decision.manual }),
        },
        decision.hold ?? null,
      );
    } catch {
      // The oracle reports telemetry failures even after committing the plan or ledger entry.
      notes.push(
        "note: gate telemetry could not be recorded; restore the local ledger and gate index",
      );
    }
    return notes;
  };
}
