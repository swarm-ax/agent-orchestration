// `select --role orchestrator` (orch_dispatch_orchestrator.py) with the default orchestrator
// preferences, which is all `assets-shape.ts` admits: `ladder: auto`, no per-provider defaults.
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { candRef, dispatchRef, noteLines, pickable, rank, ranking, type Row } from "./rank.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

export const TIERS = ["T1", "T2", "T3"];
const MAX_EFFORT = "high";
const MAX_ESCALATIONS = 2;
const decimalText = pythonRegex(String.raw`^\d+\.\d+\Z`);

export type Ladder = {
  coordination: string;
  /** Flags given that the orchestrator does not read, in Python's order. */
  ignored: readonly string[];
  pairs: readonly string[];
};

export type Rung = { row: Row; effort: string; score: number };

const rungs = (row: Row): Rung[] => row.rated.map(([effort, score]) => ({ row, effort, score }));

/** The start offer, then each rung of its provider that scores higher than the one before. */
export function sameProvider(cands: readonly Row[], start: Row): Rung[] {
  const all = rungs(start);
  const from = all.findIndex((rung) => rung.effort === start.effort);
  const ladder = all.slice(from, from + 1);
  const peers = cands.filter((row) => row.provider === start.provider && row.pair !== start.pair);
  for (const rung of [...all.slice(from + 1), ...peers.flatMap(rungs)])
    if (rung.score > (ladder.at(-1)?.score ?? 0)) ladder.push(rung);
  return ladder.slice(0, MAX_ESCALATIONS + 1);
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
  const note = `note: provider switch is not an escalation (score ${shown(best.score)} <= ladder top ${shown(top)})`;
  return { rung: best, note };
}

/** A plan can name a coordinator to ask before the switch; only an empty plans directory cannot. */
export function requireNoPlans(env: RoutingEnv): void {
  const plans = join(dirname(resolve(env.cwd, env.assetsPath)), "plans");
  try {
    if (readdirSync(plans).length === 0) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
  }
  deferNow("a plan may name the coordinator for the switch");
}

export function buildLadder(
  coordination: string,
  floor: number,
  scan: ReturnType<typeof rank>,
  env: RoutingEnv,
  ignored: readonly string[] = [],
  deferRef?: string,
): { lines: string[]; act: string } {
  const tier = TIERS[Number(coordination)] ?? deferNow("coordination");
  const start = pickable(scan);
  const same = sameProvider(scan.rows, start);
  const top = Math.max(...same.map((rung) => rung.score));
  const others = scan.rows.filter((row) => row.provider !== start.provider);
  const other = providerSwitch(others, top);
  if (other.rung) requireNoPlans(env);
  const ref = (rung: Rung) => candRef(rung.row, rung.effort);
  const lines = [
    `orchestrator tier ${tier} (>= ${floor}; coordination ${coordination})`,
    "ladder: " + same.map(ref).join(" -> "),
  ];
  if (other.rung)
    lines.push(`provider switch (phase boundary, ask the user first): ${ref(other.rung)}`);
  if (ignored.length > 0)
    lines.push(`note: ignored for --role orchestrator: ${ignored.join(", ")}`);
  const notes = [...noteLines(scan.notes), ...(other.note === undefined ? [] : [other.note])];
  if (notes.length > 10) deferNow("capped notes");
  const body =
    deferRef === undefined
      ? "climb the ladder only on an escalation trigger (references/escalation.md)" +
        (other.rung ? "; ask the user before the provider switch" : "")
      : `do not defer ${deferRef}` +
        (other.rung
          ? `; ask the user before the phase-boundary provider switch to ${ref(other.rung)}`
          : "");
  const act = `launch the orchestrator on ${dispatchRef(start)}; ${body}; log it with --role orchestrator --rubric <rubric>`;
  return { lines: [...lines, ...notes], act };
}

export function selectLadder(given: Ladder, env: RoutingEnv): RoutingResult {
  return ranking(env, ({ context, floors }) => {
    const tier = TIERS[Number(given.coordination)] ?? deferNow("coordination");
    const floor = Number(floors.get(tier));
    const scan = rank(context(floor, { ladderCap: MAX_EFFORT }), given.pairs);
    const { lines, act } = buildLadder(given.coordination, floor, scan, env, given.ignored);
    return handled(0, [...lines, action(act)]);
  });
}
