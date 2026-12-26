// Plain `orch.py defer` gate verdict: evaluates selection without follow-up writes, pre-checks
// every write condition, and records the `usable-selection` verdict via `defer-gate-io.ts`.
import type { YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import {
  deferStamp,
  inputDigest,
  requireCoordinatorQuiet,
  requirePlainAssets,
  stampNow,
} from "./defer-gate-digest.ts";
import { loadDeferHost, saveArchiveCache } from "./defer-gate-host.ts";
import { gateRepo, isSharedDefer, precheckGate, recordDeferRefusal } from "./defer-gate-io.ts";
import { calibrated, cooled } from "./history.ts";
import { providerSwitch, requireNoPlans, sameProvider, type Rung } from "./ladder.ts";
import { candRef, dispatchRef, noteLines, pickable, rank, type Context } from "./rank.ts";
import { rankReviewer } from "./reviewer-rank.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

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
const ORCH_TIERS = ["T1", "T2", "T3"];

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
    const tier = ORCH_TIERS[Number(call.coordination)] ?? deferNow("coordination");
    const floor = Number(floors.get(tier));
    const scan = rank(ctx(floor, "high"), call.pairs);
    const start = pickable(scan);
    const same = sameProvider(scan.rows, start);
    const other = providerSwitch(
      scan.rows.filter((r) => r.provider !== start.provider),
      Math.max(...same.map((r: Rung) => r.score)),
    );
    if (other.rung) requireNoPlans(env);
    const ref = (r: Rung) => candRef(r.row, r.effort);
    const notes = [...noteLines(scan.notes), ...(other.note === undefined ? [] : [other.note])];
    if (notes.length > 10) deferNow("capped notes");
    const sw = other.rung
      ? `; ask the user before the phase-boundary provider switch to ${ref(other.rung)}`
      : "";
    lines = [
      `orchestrator tier ${tier} (>= ${floor}; coordination ${call.coordination})`,
      `ladder: ${same.map(ref).join(" -> ")}`,
      ...(other.rung
        ? [`provider switch (phase boundary, ask the user first): ${ref(other.rung)}`]
        : []),
      ...notes,
    ];
    act = `launch the orchestrator on ${dispatchRef(start)}; do not defer ${call.ref}${sw}; log it with --role orchestrator --rubric <rubric>`;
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
  const roundAssets: { map: YamlMap; text: string } = { map: baseAssets, text: assetsText };
  precheckGate(ledger, roundAssets, env, call.ref, repo);
  const gateNotes: string[] = [];
  saveArchiveCache(loaded.pending, env.env);
  recordDeferRefusal(ledger, roundAssets, env, call.ref, repo, stamp, digest, gateNotes);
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
