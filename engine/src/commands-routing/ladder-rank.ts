import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { preference } from "../core/entry.ts";
import { buildLadder, type Ladder } from "./ladder.ts";
import type { RecordedPick } from "./record-rows.ts";
import {
  bands,
  implementerOffers,
  orderOffers,
  type RankCall,
  paceAdvice,
  rungOf,
  spareAdvisory,
} from "./reviewer-rank.ts";
import { scores } from "./reviewer-view.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export type { Ladder };

export function rankLadder(
  given: Ladder,
  env: RoutingEnv,
  harness: string,
  host: SelectHost,
  select?: Pick<RankCall, "serviceTier" | "unreadableOffer" | "onEmpty">,
): ReturnType<typeof buildLadder> & { excluded: ReadonlyMap<string, Set<string>> } {
  if (preference(host.assets, "orchestrator") !== undefined) deferNow("orchestrator preferences");
  // Python suppresses the ignored-flags note for any conditional approval, even
  // when its target is absent from the offers. requireDefaults checks approved_fast.
  const emergency = preference(host.assets, "approved_emergency");
  if (
    Array.isArray(emergency) &&
    emergency.some((entry) => entry instanceof Map && entry.has("when"))
  )
    deferNow("a pending grant");
  const offers = implementerOffers(
    {
      available: given.pairs,
      implementer: "",
      complexity: "",
      ...select,
      risk: given.risk,
      untracked: true,
      coordination: given.coordination,
    },
    host,
  );
  const { scan, floor, assets } = offers;
  if (scan.rows.length === 0 && given.current === undefined) select?.onEmpty?.(offers);
  if (scan.granted.size && select === undefined) deferNow("a pending grant");
  const order = (rows: typeof scan.rows) => {
    orderOffers(host.catalog, rows);
    bands(rows, assets);
    return rows[0];
  };
  const original = [...scan.rows];
  const pick = order(scan.rows);
  const preferred = paceAdvice(original, pick, order);
  if (given.current !== undefined && preferred.length > 0)
    deferNow("a pace note at a phase boundary");
  const advice = spareAdvisory(scan, preferred);
  const ladder = buildLadder(
    given.coordination,
    floor,
    { ...scan, advice },
    env,
    given.ignored,
    undefined,
    { host, harness, current: given.current },
  );
  const tierNote = ladder.rungs[0]?.row.serviceTier?.advisory;
  ladder.lines.push(...scan.granted);
  if (tierNote !== undefined) ladder.lines.push(tierNote);
  return { ...ladder, excluded: scan.excluded };
}

export function orchestratorPick(
  { act, rungs }: ReturnType<typeof rankLadder>,
  plansDir: string,
): RecordedPick {
  const chosen = rungs[0] ?? deferNow("missing orchestrator rung");
  const details = scores(
    rungs.map(({ row, effort, score }) => [rungOf({ ...row, effort }), score] as const),
    plansDir,
  );
  const scoreBreakdown = new Map<string, PyJson>();
  for (const [rung, detail] of Array.from(details)) scoreBreakdown.set(rung, detail);
  return {
    poolId: chosen.row.pool,
    rung: rungOf(chosen.row),
    serviceTier: "default",
    candidates: [...scoreBreakdown.keys()],
    scoreBreakdown,
    provisional: false,
    quotaReasonMask: new Map<string, PyJson>([
      ["exhausted", 0],
      ["capacity", 0],
      ["capped", 0],
      ["over_pace", 0],
    ]),
    action: act,
  };
}
