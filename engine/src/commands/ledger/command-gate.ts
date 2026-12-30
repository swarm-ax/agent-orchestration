import { checkDeferWriter, deferGatePorts } from "../../commands-routing/defer-gate-ports.ts";
import type { Policy } from "../../core/entry.ts";
import type { HostInput } from "../../host/types.ts";
import { sortedCompactDigest } from "../landing/forge/markers.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import { flagStamp, localStamp } from "./clock.ts";
import { gateContext } from "./gate-context.ts";
import { gateDigest, gateLabel, gateRepoLabel, instant } from "./gate-rows.ts";
import { GATE_RECORD_WARNING, recordGate, type Gate, type Hold } from "./gate-state.ts";

type Decision = Pick<Gate, "gate" | "label" | "manual"> & {
  inputs: PyJson;
  omitInputs?: boolean;
  typedInputs?: boolean;
  now: string;
  root: string;
  hold?: Hold;
  grants?: Gate["grants"];
  repo?: string;
  resolvedRepo?: string;
  policy?: Policy;
  preciseNow?: string;
};

function gateTime(explicit: string): { stamp: string; micros: number } {
  const at = new Date();
  const stamp = explicit === "" ? localStamp(at) : flagStamp(explicit);
  const micros = instant(stamp)?.micros ?? deferNow("cannot parse gate timestamp");
  return { stamp, micros: micros + (explicit === "" ? at.getMilliseconds() * 1000 : 0) };
}

export function prepareCommandGate(
  scope: HostInput,
  ledger: string,
  decision: Decision,
): (commit?: () => boolean) => string[] {
  const { assets, env, repo } = gateContext(
    scope,
    decision.root,
    decision.repo,
    decision.policy,
    decision.resolvedRepo,
  );
  const precise = decision.preciseNow;
  const now =
    precise === undefined
      ? () => gateTime(decision.now)
      : () => ({
          stamp: precise.slice(0, 19) + precise.slice(-6),
          micros: instant(precise)?.micros ?? deferNow("cannot parse gate timestamp"),
        });
  gateLabel(decision.label);
  gateRepoLabel(repo);
  now();
  checkDeferWriter(ledger, assets, env);
  const digest = decision.typedInputs === true ? sortedCompactDigest : gateDigest;
  const inputDigest = decision.omitInputs === true ? undefined : digest(decision.inputs);
  return (commit) => {
    const notes: string[] = [];
    const state = { completed: false };
    try {
      recordGate(
        { ...deferGatePorts(ledger, assets, env, notes), plainIndex: true },
        {
          gate: decision.gate,
          label: decision.label,
          repo: () => repo,
          now,
          inputs: () => null,
          ...(inputDigest === undefined ? {} : { inputDigest }),
          retryAfter: null,
          grants: decision.grants ?? new Map(),
          ...(decision.manual === undefined ? {} : { manual: decision.manual }),
        },
        decision.hold ?? null,
        commit === undefined
          ? undefined
          : () => {
              const record = commit();
              state.completed = true;
              return record;
            },
      );
    } catch (error) {
      if (!state.completed) throw error;
      notes.push(GATE_RECORD_WARNING);
    }
    return notes;
  };
}

export function writeCommandGate(scope: HostInput, ledger: string, decision: Decision): string[] {
  return prepareCommandGate(scope, ledger, decision)();
}
