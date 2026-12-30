import { pyDumps } from "../landing/forge/executable.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { sameItem } from "../landing/forge/py-value.ts";
import { instantOf, prepareForgeStates } from "../plans/forge-cache.ts";
import { updateCache } from "../plans/forge-file.ts";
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
  wanted: ReadonlyMap<string, ReadonlySet<number>>;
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
  states: ReturnType<typeof prepareForgeStates>["states"];
  commit: () => void;
  commitStates: () => void;
} {
  const { ctx, path, opts, at, pre, wanted, explicitRaw, explicitForge, flowRecs } = read;
  const observation = prepareForgeStates(ctx, wanted, opts, at, pre);
  const commitStates = commitPreference(path, observation.lock, observation.merge);
  if (statesOnly)
    return {
      states: observation.states,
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
  const flow = rf.planFlow(ctx, pre, flowRecs, explicitRaw, at.micros, opts);
  const ranking = rank(
    views.map((view) => view.plan),
    at.iso,
    Buffer.from(pyDumps(mergeRefs(pre))),
  );
  const willLock = observation.lock || signatures.seen.length > 0 || flow.entries.size > 0;
  return {
    states: observation.states,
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
