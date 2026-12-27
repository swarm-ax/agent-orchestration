import { checkDeferWriter, deferGatePorts } from "../../commands-routing/defer-gate-ports.ts";
import type { HostInput } from "../../host/types.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import { flagStamp, localStamp } from "./clock.ts";
import { gateContext } from "./gate-context.ts";
import { gateDigest, gateLabel, gateRepoLabel, instant } from "./gate-rows.ts";
import { recordGate, type Gate, type Hold } from "./gate-state.ts";

type Decision = Pick<Gate, "gate" | "label" | "manual"> & {
  inputs: PyJson;
  now: string;
  root: string;
  hold?: Hold;
};

function gateTime(explicit: string): { stamp: string; micros: number } {
  const at = new Date();
  const stamp = explicit === "" ? localStamp(at) : flagStamp(explicit);
  const micros = instant(stamp)?.micros ?? deferNow("cannot parse gate timestamp");
  return { stamp, micros: micros + (explicit === "" ? at.getMilliseconds() * 1000 : 0) };
}

export function writeCommandGate(scope: HostInput, ledger: string, decision: Decision): string[] {
  const { assets, env, repo } = gateContext(scope, decision.root);
  gateLabel(decision.label);
  gateRepoLabel(repo);
  gateTime(decision.now);
  checkDeferWriter(ledger, assets, env);
  const inputDigest = gateDigest(decision.inputs);
  const notes: string[] = [];
  recordGate(
    { ...deferGatePorts(ledger, assets, env, notes), plainIndex: true },
    {
      gate: decision.gate,
      label: decision.label,
      repo: () => repo,
      now: () => gateTime(decision.now),
      inputs: () => null,
      inputDigest,
      retryAfter: null,
      grants: new Map(),
      ...(decision.manual === undefined ? {} : { manual: decision.manual }),
    },
    decision.hold ?? null,
  );
  return notes;
}
