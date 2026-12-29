import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { pythonRegex } from "../parity/regex.ts";
import { text, type Flags } from "./argv.ts";
import { badPairs, parseRung, type SelectInputs } from "./inputs.ts";
import { instanceCaps, mayQueue, orchestratorPick, rankLadder } from "./ladder-rank.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { recordSelection } from "./record-selection.ts";
import { REASONS } from "./reviewer-rank.ts";
import { loadSelfHost, saveArchiveCache, withArchiveMemo } from "./select-orchestrator-host.ts";
import {
  action,
  deferNow,
  handled,
  isConflict,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

export const SELF_REF = pythonRegex(
  String.raw`^orchestrator-self-[A-Za-z0-9_.-]{0,45}[A-Za-z0-9_.]\Z`,
);
const ATTEMPTS = 3;
const FLAGS = [
  "--available",
  "--exclude-provider",
  "--role",
  "--coordination",
  "--ref",
  "--run-id",
  "--phase",
  "--current",
];

function exclusionMask(excluded: ReadonlyMap<string, Set<string>>): Map<string, PyJson> {
  const mask = new Map<string, PyJson>();
  for (const reason of REASONS) mask.set(reason, excluded.get(reason)?.size ?? 0);
  return mask;
}

type SelfOffers = {
  pairs: readonly string[];
  inputs: SelectInputs;
  harness: string;
};

/** The plain self-selection ladder, optionally recorded for dispatch-check. */
export function selectOrchestratorRef(
  flags: Flags,
  initial: SelfOffers,
  env: RoutingEnv,
  owner: import("./owner-result.ts").OwnerOutput,
  refresh: () => SelfOffers,
): RoutingResult {
  const ref = text(flags, "--ref");
  const coordination = text(flags, "--coordination");
  const runId = flags.has("--run-id") ? text(flags, "--run-id") : undefined;
  const current = flags.has("--current") ? parseRung(text(flags, "--current")) : undefined;
  if (
    [...flags.keys()].some((key) => !FLAGS.includes(key)) ||
    !flags.has("--available") ||
    flags.has("--current") !== (current !== undefined) ||
    flags.has("--phase") !== (current !== undefined) ||
    coordination === "" ||
    env.repoRoot === ""
  )
    return deferNow("--ref needs Python");

  return withArchiveMemo(() => {
    let offers = initial;
    for (let attempt = 0; ; attempt++) {
      try {
        return attemptSelection({ ref, runId, coordination, current }, offers, env, attempt, owner);
      } catch (error) {
        if (!isConflict(error) || attempt + 1 >= ATTEMPTS) throw error;
      }
      env.selectHooks?.onReload?.();
      owner.note = "";
      offers = refresh();
    }
  });
}

function attemptSelection(
  {
    ref,
    runId,
    coordination,
    current,
  }: {
    ref: string;
    runId: string | undefined;
    coordination: string;
    current: ReturnType<typeof parseRung>;
  },
  { inputs, pairs, harness }: SelfOffers,
  env: RoutingEnv,
  attempt: number,
  owner: import("./owner-result.ts").OwnerOutput,
): RoutingResult {
  if (pairs.length === 0 || badPairs(pairs).length > 0) deferNow("--ref needs Python");
  const host = loadSelfHost(ref, inputs, env, harness, runId !== undefined, owner);
  // The port writes no queue here, so it leaves the call to Python before the first lock.
  if (mayQueue(instanceCaps(host, { role: "orchestrator", ref }, env), pairs))
    deferNow("instance caps");
  const ladder = rankLadder(
    { coordination, risk: "", ignored: [], pairs, current, capsCounted: true },
    env,
    harness,
    host,
  );
  const notes = ledgerLines(host);
  const call = { orchestrator: true as const, ref, runId, complexity: "", risk: "" };
  const basePick = orchestratorPick(ladder, host.plansDir);
  const pick =
    ladder.excluded.size > 0
      ? { ...basePick, quotaReasonMask: exclusionMask(ladder.excluded) }
      : basePick;
  const recorded = recordSelection(call, host, pick, env, { attempt, tip: host.tip });
  if (recorded.failed) return handled(1, [action(recorded.action)]);
  saveArchiveCache(host.pending, env.env);
  return handled(0, [
    ...ladder.lines,
    ...notes,
    ...(recorded.gateNotes ?? []),
    action(recorded.action),
  ]);
}
