// `orch_dispatch_orchestrator._compute_orchestrator_ladder` as `launch` calls it: the spec's and
// the assets' orchestrator preferences, without `select`'s report lines.
import { preference } from "../core/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import { providerSwitch, sameProvider, type Rung } from "./ladder.ts";
import { explicitRungs, offers, type LaunchLadderCall } from "./launch-ladder-explicit.ts";
import { orchestratorPrefs, type OrchestratorPrefs } from "./orchestrator-prefs.ts";
import { EFFORTS, noteLines, pickable, type Row, type Scan } from "./rank.ts";
import { bands, orderOffers, paceAdvice, spareAdvisory } from "./reviewer-rank.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

export type LaunchLadder = {
  same: Rung[];
  switchRung: Rung | undefined;
  notes: string[];
  maxEscalations: number;
  unflaggedFindings: number;
};

/** `defaults[provider]` raises the start effort when it is rated, higher and still at the floor. */
function startRung(row: Row, prefs: OrchestratorPrefs, floor: number): Row {
  const provider = row.provider;
  const effort =
    prefs.defaults.get(provider) ??
    [...prefs.defaults].find(([key]) => models.norm(key) === models.norm(provider))?.[1];
  const score = row.rated.find(([name]) => name === effort)?.[1];
  if (effort === undefined || score === undefined) return row;
  if (EFFORTS.indexOf(effort) <= EFFORTS.indexOf(row.effort) || score < floor) return row;
  if (row.pace?.read.aware !== undefined) deferNow("a default effort over pace");
  return { ...row, effort };
}

export function rankLaunchLadder(call: LaunchLadderCall, host: SelectHost): LaunchLadder {
  const configured = orchestratorPrefs(host.assets);
  const prefs = {
    ...configured,
    ladder: call.ladder ?? configured.ladder,
    maxEscalations: call.maxEscalations ?? configured.maxEscalations,
  };
  const emergency = preference(host.assets, "approved_emergency");
  if (
    Array.isArray(emergency) &&
    emergency.some((entry) => entry instanceof Map && entry.has("when"))
  )
    deferNow("a pending grant");
  const limit = prefs.maxEscalations + 1;
  const shared = {
    maxEscalations: prefs.maxEscalations,
    unflaggedFindings: prefs.unflaggedFindings,
  };
  const early: string[] = [...prefs.notes];
  if (prefs.ladder !== "auto") {
    const { rungs, notes } = explicitRungs(prefs.ladder, call, host, prefs);
    early.push(...notes);
    const first = rungs[0];
    if (first !== undefined) {
      const same = rungs.filter((rung) => rung.row.provider === first.row.provider);
      return {
        same: same.slice(0, limit),
        switchRung: rungs.find((rung) => rung.row.provider !== first.row.provider),
        notes: noteLines([], early),
        ...shared,
      };
    }
    early.push("explicit orchestrator ladder had no usable entry; falling back to auto");
  }
  const { scan, floor, assets } = offers(call, host, prefs);
  if (scan.granted.size) deferNow("a pending grant");
  const order = (rows: Scan["rows"]) => {
    orderOffers(host.catalog, rows);
    bands(rows, assets);
    return rows[0];
  };
  const original = [...scan.rows];
  const pick = order(scan.rows);
  const advice = spareAdvisory(scan, paceAdvice(original, pick, order));
  const same = sameProvider(scan.rows, startRung(pickable(scan), prefs, floor), limit);
  const top = Math.max(...same.map((rung) => rung.score));
  const start = same[0]?.row.provider;
  const other = providerSwitch(
    scan.rows.filter((row) => row.provider !== start),
    top,
  );
  const extra = [
    ...early,
    ...scan.notes.map(([pair, reason]) => `${pair}: ${reason}`),
    ...(other.note === undefined ? [] : [other.note]),
  ];
  return { same, switchRung: other.rung, notes: [...advice, ...noteLines([], extra)], ...shared };
}
