// `select --role orchestrator` (orch_dispatch_orchestrator.py) with the default orchestrator
// preferences, which is all `assets-shape.ts` admits: `ladder: auto`, no per-provider defaults.
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import type { Rung as Current } from "./inputs.ts";
import { coordinatorApproval, coordinatorTarget } from "./ladder-coordinator.ts";
import { reserveNotes } from "./pace-order.ts";
import { candRef, dispatchRef, noteLines, pickable, type Scan, type Row } from "./rank.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export const TIERS = ["T1", "T2", "T3"];

const MAX_ESCALATIONS = 2;
const decimalText = pythonRegex(String.raw`^\d+\.\d+\Z`);

export type Ladder = {
  coordination: string;
  fastTierComplexity?: string;
  /** Python lists risk as ignored but uses it for the quota reserve exemption. */
  risk: string;
  ignored: readonly string[];
  pairs: readonly string[];
  current?: Current | undefined;
};

export type Rung = { row: Row; effort: string; score: number };

const rungs = (row: Row): Rung[] => row.rated.map(([effort, score]) => ({ row, effort, score }));

/** The start offer, then each rung of its provider that scores higher than the one before. */
export function sameProvider(
  cands: readonly Row[],
  start: Row,
  limit = MAX_ESCALATIONS + 1,
): Rung[] {
  const all = rungs(start);
  const from = all.findIndex((rung) => rung.effort === start.effort);
  const ladder = all.slice(from, from + 1);
  const peers = cands.filter((row) => row.provider === start.provider && row.pair !== start.pair);
  for (const rung of [...all.slice(from + 1), ...peers.flatMap(rungs)])
    if (rung.score > (ladder.at(-1)?.score ?? 0)) ladder.push(rung);
  return ladder.slice(0, limit);
}

/**
 * Python prints an integer-valued float as `52.0`, which the parsed number cannot tell, and a
 * magnitude under 1e-4 as `5e-05`. From 1e16, where it also turns scientific, `decimalText` fails.
 */
const shown = (score: number): string =>
  decimalText.test(String(score)) && score >= 1e-4 ? String(score) : deferNow("score text");

/** The other provider's rung: the first that escalates, else the best one with a note. */
export function providerSwitch(
  others: readonly Row[],
  top: number,
): { rung?: Rung; note?: string } {
  for (const row of others) {
    const higher = rungs(row).find((rung) => rung.score > top);
    if (higher) return { rung: higher };
  }
  // Highest score, then the earlier offer and the lower effort, as `max` picks in Python.
  const best = others.flatMap(rungs).sort((a, b) => b.score - a.score)[0];
  if (best === undefined) return {};
  const note = `provider switch is not an escalation (score ${shown(best.score)} <= ladder top ${shown(top)})`;
  return { rung: best, note };
}

/** A plan can name a coordinator to ask before the switch; only an empty plans directory cannot. */
function requireNoPlans(env: RoutingEnv): void {
  const plans = join(dirname(resolve(env.cwd, env.assetsPath)), "plans");
  try {
    if (readdirSync(plans).length === 0) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
  }
  deferNow("a plan may name the coordinator for the switch");
}

/** With default phase preferences, the ladder still launches from its first rung. */
function phaseNote(rows: readonly Row[], current: Current): string {
  const pair = `${current.provider}:${current.model}`;
  const row = rows.find((candidate) => candidate.pair === pair && candidate.id === current.model);
  if (row === undefined) deferNow("current rung needs Python");
  return `note: phase effort is off (preferences.orchestrator.phase_effort); stay on ${candRef(row, current.effort)}`;
}

/** `defer` shares the ladder and leaves a reserve pick to Python. */
const startOf = (scan: Scan, shared: boolean): Row =>
  shared ? pickable(scan) : (scan.rows[0] ?? deferNow("no offer meets the tier"));

/** The start's pace note; Python counts the ladder's rungs and the switch as its competitors. */
const startNotes = (start: Row, same: readonly Rung[], other: Rung | undefined): string[] =>
  reserveNotes(
    start,
    [...same, ...(other ? [other] : [])].map((rung) => rung.row),
  );

export function buildLadder(
  coordination: string,
  floor: number,
  scan: Scan,
  env: RoutingEnv,
  ignored: readonly string[] = [],
  deferRef?: string,
  select?: { host: SelectHost; harness: string; current?: Current | undefined },
): { lines: string[]; notes: string[]; act: string; rungs: Rung[] } {
  const tier = TIERS[Number(coordination)] ?? deferNow("coordination");
  // At a phase boundary, as for `defer`, a reserve start is left to Python.
  const start = startOf(scan, select === undefined || select.current !== undefined);
  const same = sameProvider(scan.rows, start);
  const top = Math.max(...same.map((rung) => rung.score));
  const others = scan.rows.filter((row) => row.provider !== start.provider);
  const other = providerSwitch(others, top);
  let target: string | undefined;
  if (other.rung) {
    if (select === undefined) requireNoPlans(env);
    else target = coordinatorTarget(select.host, env, select.harness);
  }
  const ref = (rung: Rung) => candRef(rung.row, rung.effort);
  const lines = [
    `orchestrator tier ${tier} (>= ${floor}; coordination ${coordination})`,
    "ladder: " + same.map(ref).join(" -> "),
  ];
  if (other.rung)
    lines.push(
      target === undefined
        ? `provider switch (phase boundary, ask the user first): ${ref(other.rung)}`
        : `provider switch (phase boundary, ask coordinator ${target} first): ${ref(other.rung)}`,
    );
  if (ignored.length > 0)
    lines.push(`note: ignored for --role orchestrator: ${ignored.join(", ")}`);
  const notes = noteLines(scan.notes, other.note === undefined ? [] : [other.note]);
  // Python prints the start's pace note before the ranking's advice.
  const pace =
    select !== undefined && select.current === undefined ? startNotes(start, same, other.rung) : [];
  if (select?.current !== undefined) notes.push(phaseNote(scan.rows, select.current));
  const body =
    deferRef === undefined
      ? "climb the ladder only on an escalation trigger (references/escalation.md)" +
        (other.rung
          ? target === undefined
            ? "; ask the user before the provider switch"
            : "; " +
              coordinatorApproval(target, "approve provider switch", "stay on the current provider")
          : "")
      : `do not defer ${deferRef}` +
        (other.rung
          ? `; ask the user before the phase-boundary provider switch to ${ref(other.rung)}`
          : "");
  const act = `launch the orchestrator on ${dispatchRef(start)}; ${body}; log it with --role orchestrator --rubric <rubric>`;
  const noted = [...pace, ...(scan.advice ?? []), ...notes];
  return {
    lines: [...lines, ...noted],
    notes: noted,
    act,
    rungs: other.rung === undefined ? same : [...same, other.rung],
  };
}
