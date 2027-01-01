// `orch_dispatch_orchestrator._eval_explicit_ladder`, and the offer scan both launch ladders use.
import { isAscii, parsePme } from "../commands/review/node-round-adapters.ts";
import { strip } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import type { Rung } from "./ladder.ts";
import type { OrchestratorPrefs } from "./orchestrator-prefs.ts";
import { EFFORTS, type Row } from "./rank.ts";
import { implementerOffers } from "./reviewer-rank.ts";
import { writtenAsDecimal } from "./reviewer-view.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

export type LaunchLadderCall = {
  coordination: string;
  complexity: string;
  risk: string;
  pairs: readonly string[];
  ladder: "auto" | readonly string[] | undefined;
  maxEscalations: number | undefined;
};

export function offers(
  call: LaunchLadderCall,
  host: SelectHost,
  prefs: OrchestratorPrefs,
  floor?: number,
): ReturnType<typeof implementerOffers> {
  const tier = prefs.tiers[Number(call.coordination)] ?? deferNow("coordination");
  return implementerOffers(
    {
      available: call.pairs,
      implementer: "",
      complexity: call.complexity,
      risk: call.risk,
      untracked: true,
      coordination: call.coordination,
      ladder: { tier, cap: prefs.maxEffort, floor },
    },
    host,
  );
}

const lower = (text: string): string =>
  isAscii(text) ? text.toLowerCase() : deferNow("ladder route needs Python");

/** `_match_catalog_offer`: the exact route, or this provider's one offer of the catalog model. */
function matchOffer(
  host: SelectHost,
  pairs: readonly string[],
  provider: string,
  mid: string,
): { pair?: string; ambiguous: boolean } {
  const offered = new Map<string, string>();
  for (const pair of pairs) {
    const advertised = pair.slice(0, pair.indexOf(":"));
    if (lower(advertised) !== lower(provider)) continue;
    const raw = strip(pair.slice(advertised.length + 1));
    if (advertised === provider || !offered.has(raw)) offered.set(raw, pair);
  }
  const exact = offered.get(mid);
  if (exact !== undefined) return { pair: exact, ambiguous: false };
  const [model, ambiguous] = host.resolve(mid, false, true);
  if (model === undefined) return { ambiguous };
  const matches = [...offered].filter(([raw]) => host.resolve(raw, true, true)[0] === model);
  const only = matches.length === 1 ? matches[0]?.[1] : undefined;
  return only === undefined ? { ambiguous: matches.length > 1 } : { pair: only, ambiguous: false };
}

const scoreText = (score: number, host: SelectHost): string =>
  (Number.isInteger(score) && writtenAsDecimal(score, host.plansDir)) ||
  (score !== 0 && Math.abs(score) < 1e-4)
    ? deferNow("score text")
    : String(score);

/** `_eval_explicit_ladder`: the configured rungs that are offered, usable and at the tier floor. */
export function explicitRungs(
  items: readonly unknown[],
  call: LaunchLadderCall,
  host: SelectHost,
  prefs: OrchestratorPrefs,
  granted: Set<string>,
): { rungs: Rung[]; notes: string[] } {
  const tier = prefs.tiers[Number(call.coordination)] ?? deferNow("coordination");
  const floor = Number(models.tierFloors(host.assets).get(tier));
  const { scan } = offers(call, host, prefs, 0);
  for (const line of scan.granted) granted.add(line);
  const usable = new Map<string, Row>(scan.rows.map((row) => [row.pair, row]));
  const reasons = new Map<string, string>(scan.notes.toReversed());
  const found: Rung[] = [];
  const notes: string[] = [];
  for (const item of items) {
    if (typeof item === "string" && !isAscii(item)) deferNow("ladder entry needs Python");
    const parsed = parsePme(item, false, false);
    if (parsed === undefined) {
      notes.push("invalid configured provider:model@effort rung");
      continue;
    }
    const [provider, mid, effort] = parsed;
    const { pair, ambiguous } = matchOffer(host, call.pairs, provider, mid);
    if (pair === undefined) {
      notes.push(
        ambiguous ? "configured rung is ambiguous" : "configured rung is not in --available",
      );
      continue;
    }
    const row = usable.get(pair);
    if (row === undefined) {
      notes.push(`${String(item)}: ${reasons.get(pair) ?? "not usable"}`);
      continue;
    }
    const blocked = row.blocked ?? deferNow("blocked efforts");
    if (blocked.has(effort) || EFFORTS.indexOf(effort) > EFFORTS.indexOf(prefs.maxEffort)) {
      notes.push(`${String(item)}: effort ${effort} exceeds max_effort ${prefs.maxEffort}`);
      continue;
    }
    const score = row.rated.find(([name]) => name === effort)?.[1];
    if (score === undefined) notes.push(`${String(item)}: effort ${effort} is not rated`);
    else if (score < floor)
      notes.push(`${String(item)}: score ${scoreText(score, host)} below ${tier} floor ${floor}`);
    else found.push({ row, effort, score });
  }
  return { rungs: found, notes };
}
