// Plain `orch.py defer` gate verdict: evaluates selection without follow-up writes, pre-checks
// every write condition, and records the `usable-selection` verdict via `defer-gate-io.ts`.
import { blankPathOption } from "../commands/shared/blank-path.ts";
import * as models from "../reviewer-selection/entry.ts";
import {
  deferStamp,
  inputDigest,
  requireCoordinatorQuiet,
  requirePlainAssets,
  stampNow,
} from "./defer-gate-digest.ts";
import { loadDeferHost, saveArchiveCache, type YamlMap } from "./defer-gate-host.ts";
import { gateRepo, isSharedDefer, precheckGate, recordDeferRefusal } from "./defer-gate-io.ts";
import { calibrated, cooled } from "./history.ts";
import { buildLadder, TIERS } from "./ladder.ts";
import { dispatchRef, noteLines, pickable, rank, type Context } from "./rank.ts";
import { rankReviewer } from "./reviewer-rank.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

export { blankPathOption };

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
  pairs: readonly string[];
  present: boolean;
};

const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];

function verdict(call: DeferCall, env: RoutingEnv): RoutingResult {
  const stamp = deferStamp(call.nowFlag, env);
  const { folder, assetsMap, assetsText, catalog, loaded, plansDir } = loadDeferHost(
    call.present,
    env,
  );
  requirePlainAssets(assetsMap);
  requireCoordinatorQuiet(plansDir, env);
  const match = models.resolver(catalog);
  const baseAssets: YamlMap = assetsMap ?? new Map();
  const host = {
    assets: baseAssets,
    catalog,
    resolve: match,
    now: stampNow(stamp),
    plansDir,
    rows: loaded.rows,
    unranked: [],
    pending: loaded.pending,
    mark: { activePath: "", revision: [] },
    roots: env.repoRoot === "" ? [] : [env.repoRoot],
    inputs: "",
    inputsUnchanged: () => true,
  };
  const assets = cooled(host.assets, host.rows, match, host.now);
  models.checkView(assets);
  const floors = models.tierFloors(assets);
  const ctx = (floor: number, ladderCap?: string): Context => ({
    assets,
    floor,
    paced: floor >= Number(floors.get("T3")),
    resolve: match,
    now: host.now,
    emergency: models.emergencyEfforts(catalog),
    avoid: models.avoidMatch(assets, match),
    ...(ladderCap === undefined ? {} : { ladderCap }),
  });
  let lines: string[];
  let act: string;
  if (call.effective === "reviewer") {
    const p = rankReviewer(
      {
        available: call.pairs,
        implementer: call.implementer,
        complexity: call.complexity,
        risk: call.risk,
      },
      host,
    );
    const at = p.action.indexOf(" now");
    if (at < 0) deferNow("unexpected reviewer action");
    lines = p.notes;
    act = `${p.action.slice(0, at + 4)}; do not defer ${call.ref}${p.action.slice(at + 4)}`;
  } else if (call.effective === "orchestrator") {
    const tier = TIERS[Number(call.coordination)] ?? deferNow("coordination");
    const floor = Number(floors.get(tier));
    const scan = rank(ctx(floor, "high"), call.pairs);
    ({ lines, act } = buildLadder(call.coordination, floor, scan, env, [], call.ref));
  } else {
    const base = Math.min(
      4,
      COMPLEXITY.indexOf(call.complexity) + 1 + (call.risk === "high" ? 1 : 0),
    );
    const scan = rank(ctx(Number(floors.get(`T${base}`))), call.pairs);
    const order =
      host.rows.length > 0 && scan.rows.length > 0
        ? calibrated(scan.rows, {
            rows: host.rows,
            assets,
            catalog,
            resolve: match,
            now: host.now.ms,
            complexity: call.complexity,
            risk: call.risk,
          })
        : { rows: scan.rows, lines: [] as string[] };
    const pick = pickable({ ...scan, rows: [...order.rows] });
    lines = [...order.lines, ...noteLines(scan.notes)];
    act = `dispatch ${dispatchRef(pick)} now; do not defer ${call.ref}`;
  }
  const digest = inputDigest(call, assetsMap, catalog);
  const ledger =
    call.ledger === undefined
      ? `${folder}/ledger.jsonl`
      : call.ledger.startsWith("/")
        ? call.ledger
        : `${env.cwd}/${call.ledger}`;
  const repo = gateRepo(assetsMap, env);
  const target = {
    ledger,
    assets: { map: baseAssets, text: assetsText },
    env,
    ref: call.ref,
    repo,
  };
  const now = precheckGate(target, stamp);
  const gateNotes: string[] = [];
  saveArchiveCache(loaded.pending, env.env);
  recordDeferRefusal(target, now, digest, gateNotes);
  return handled(5, [...gateNotes, ...lines, action(act)]);
}

export function runDeferVerdict(call: DeferCall, env: RoutingEnv): RoutingResult {
  try {
    return verdict(call, env);
  } catch (error) {
    if (error instanceof models.Defer) return deferNow(error.message);
    const why = isSharedDefer(error);
    if (why !== undefined) return deferNow(why);
    throw error;
  }
}
