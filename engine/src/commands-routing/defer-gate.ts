// Plain `orch.py defer` gate verdict: evaluates selection without follow-up writes, pre-checks
// every write condition, and records the verdict via `defer-gate-io.ts`.
import { blankPathOption } from "../commands/shared/blank-path.ts";
import type { YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { decideDefer } from "./defer-gate-choice.ts";
import { deferStamp, inputDigest, requirePlainAssets, stampNow } from "./defer-gate-digest.ts";
import { loadDeferHost } from "./defer-gate-host.ts";
import * as gate from "./defer-gate-io.ts";
import { loadSelectedPlan, selectionActionLines, type SelectedPlan } from "./defer-plan.ts";
import { deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

export { blankPathOption };
export { runDeferUserHold } from "./defer-user-hold.ts";
export { loadSelectedPlan, type SelectedPlan };

export type DeferHost = ReturnType<typeof loadDeferHost>;

export type DeferCall = {
  ref: string;
  role: string;
  effective: string;
  complexity: string;
  risk: string;
  coordination: string;
  implementer: string;
  plan?: string | undefined;
  ledger: string | undefined;
  nowFlag: string | undefined;
  poolCap: number;
  poolBusy: string | null;
  available: string;
  capped: ReadonlyMap<string, bigint>;
  pairs: readonly string[];
  present: boolean;
};

function verdict(call: DeferCall, env: RoutingEnv): RoutingResult {
  const selected = call.plan === undefined ? undefined : loadSelectedPlan(call.plan, call.ref, env);
  if (selected !== undefined && "kind" in selected) return selected;
  const stamp = deferStamp(call.nowFlag, env);
  const host = loadDeferHost(call.present, env, call.ref, stampNow(stamp));
  const { folder, assetsMap, assetsText, catalog } = host;
  requirePlainAssets(assetsMap, call.effective === "implementer");
  const decision = decideDefer(call, host, env);
  const digest = inputDigest(call, assetsMap, catalog);
  const ledger =
    call.ledger === undefined
      ? `${folder}/ledger.jsonl`
      : call.ledger.startsWith("/")
        ? call.ledger
        : `${env.cwd}/${call.ledger}`;
  const repo = gate.gateRepo(assetsMap, env);
  const map: YamlMap = assetsMap ?? new Map();
  const target = {
    ledger,
    assets: { map, text: assetsText },
    env,
    ref: call.ref,
    repo,
  };
  const now = gate.precheckGate(target, stamp);
  if (!host.journal.verify()) deferNow("the host changed meanwhile");
  const gateNotes: string[] = [];
  const queued = decision.queued === true;
  gate.recordDeferVerdict(target, now, digest, gateNotes, queued);
  const tail = selectionActionLines(selected, decision.act, queued);
  return queued
    ? handled(0, [...decision.lines, ...gateNotes, ...tail])
    : handled(5, [...gateNotes, ...decision.lines, ...tail]);
}

export function runDeferVerdict(call: DeferCall, env: RoutingEnv): RoutingResult {
  try {
    return verdict(call, env);
  } catch (error) {
    if (error instanceof models.Defer) return deferNow(error.message);
    const why = gate.isSharedDefer(error);
    if (why !== undefined) return deferNow(why);
    throw error;
  }
}
