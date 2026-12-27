// Plain `orch.py defer` gate verdict: evaluates selection without follow-up writes, pre-checks
// every write condition, and records the verdict via `defer-gate-io.ts`.
import { blankPathOption } from "../commands/shared/blank-path.ts";
import type { YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { decideDefer } from "./defer-gate-choice.ts";
import { deferStamp, inputDigest, requirePlainAssets, stampNow } from "./defer-gate-digest.ts";
import { loadDeferHost, saveArchiveCache } from "./defer-gate-host.ts";
import * as gate from "./defer-gate-io.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

export { blankPathOption };

export type DeferHost = ReturnType<typeof loadDeferHost>;

export type DeferCall = {
  ref: string;
  role: string;
  effective: string;
  complexity: string;
  risk: string;
  coordination: string;
  implementer: string;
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
  saveArchiveCache(host.pending, env.env);
  gate.recordDeferVerdict(target, now, digest, gateNotes, decision.queued === true);
  return decision.queued === true
    ? handled(0, [...decision.lines, ...gateNotes, action(decision.act)])
    : handled(5, [...gateNotes, ...decision.lines, action(decision.act)]);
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
