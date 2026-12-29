import { pyDumps } from "../landing/forge/executable.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { sameItem } from "../landing/forge/py-value.ts";
import type { instantOf, prepareForgeStates } from "../plans/forge-cache.ts";
import { readCache, updateCache } from "../plans/forge-file.ts";
import { mergeOpenIssueSignatures, readIssueSignatures } from "../plans/forge-reconcile.ts";
import { Deferral } from "../shared/result.ts";
import * as rf from "./board-reconcile-flow.ts";
import { admitForgeLock } from "./board-reconcile-lock.ts";
import type { BoardStatus, Rank, ReconcileResult } from "./board-view.ts";

export type ReconcileRead = {
  ctx: rf.ForgeContext;
  path: string;
  opts: rf.ForgeOpts;
  at: ReturnType<typeof instantOf>;
  pre: PyObject;
  observation: ReturnType<typeof prepareForgeStates>;
  lagIdsByPlan: ReconcileResult["lagIdsByPlan"];
  explicitRaw: string | undefined;
  explicitForge: string | undefined;
  flowRecs: Parameters<typeof rf.planFlow>[2];
};

function commitPreference(
  path: string,
  willLock: boolean,
  merge: (latest: PyObject) => PyObject,
  rewriteRepo?: string,
): () => void {
  if (willLock) admitForgeLock(path + ".lock.sqlite");
  return () => {
    if (!willLock) return;
    try {
      updateCache(
        path,
        () => undefined,
        (latest) => {
          const next = merge(latest);
          return (rewriteRepo !== undefined && next.has(rewriteRepo)) || !sameItem(next, latest)
            ? next
            : undefined;
        },
      );
    } catch (error) {
      // Python treats cache I/O failures as best effort.
      if (!(error instanceof Deferral) && !(error instanceof Error && "code" in error)) throw error;
    }
  };
}

export function preparePreference(
  read: ReconcileRead,
  views: readonly BoardStatus[],
  rank: Rank,
  statesOnly: boolean,
): Pick<ReconcileResult, "notes" | "flowActions" | "flowLines" | "proposal"> & {
  commit: () => void;
  commitStates: () => void;
} {
  const { ctx, path, opts, at, pre, observation, explicitRaw, explicitForge, flowRecs } = read;
  const commitStates = commitPreference(path, observation.lock, observation.merge);
  if (statesOnly)
    return {
      notes: [],
      flowActions: [],
      flowLines: [],
      proposal: null,
      commit: commitStates,
      commitStates,
    };

  if (explicitRaw !== undefined && explicitForge === undefined)
    rf.deferNow("board forge repository needs Python");
  const signatures =
    explicitForge === undefined
      ? { seen: [], incomplete: new Set<string>() }
      : readIssueSignatures(ctx, opts, [explicitForge]);
  const mergeRefs = (latest: typeof pre) =>
    mergeOpenIssueSignatures(observation.merge(latest), signatures.seen, at);
  // Capture the ranked cache before planFlow, matching Python's board_ranking timing.
  const rankedCache = Buffer.from(pyDumps(mergeRefs(readCache(path))));
  const flow = rf.planFlow(ctx, pre, flowRecs, explicitRaw, at.micros, opts);
  const ranking = rank(
    views.map((view) => view.plan),
    at.iso,
    rankedCache,
    read.lagIdsByPlan,
  );
  const willLock = observation.lock || signatures.seen.length > 0 || flow.entries.size > 0;
  return {
    notes: [...signatures.incomplete].sort(),
    flowActions: flow.rendered.actions,
    flowLines: [...flow.rendered.lines, ...ranking.lines],
    proposal: ranking.proposal,
    commitStates,
    commit: commitPreference(
      path,
      willLock,
      (latest) => rf.mergeFlow(mergeRefs(latest), flow.entries, at.micros),
      signatures.seen.length === 0 ? undefined : explicitForge,
    ),
  };
}
