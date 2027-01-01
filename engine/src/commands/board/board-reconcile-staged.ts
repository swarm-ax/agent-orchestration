import { checkoutOrigin } from "../../backlog/host-policy.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { admitCache, instantOf, prepareForgeStates } from "../plans/forge-cache.ts";
import { mergeIssueSignatures, readIssueSignatures } from "../plans/forge-reconcile.ts";
import * as rf from "./board-reconcile-flow.ts";
import { ledgerReconcile, missingLedgerIssues } from "./board-reconcile-ledger.ts";
import { openBoardCache } from "./board-reconcile-lock.ts";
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
  assets: YamlMap | undefined;
  ledger: Parameters<typeof ledgerReconcile>[0];
};

const NO_STAKE = { reports: false, reused: false, staged: false };

export function prepareReconciliation(
  read: ReconcileRead,
  views: readonly BoardStatus[],
  rank: Rank,
  statesOnly: boolean,
): Pick<ReconcileResult, "notes" | "flowActions" | "flowLines" | "proposal"> & {
  commit: () => void;
  commitStates: () => void;
  release: () => void;
} {
  const { ctx, path, opts, at, pre, observation, explicitRaw, explicitForge, flowRecs } = read;
  if (statesOnly) {
    // The answer shows no state, so Python's failed write changes nothing in it.
    const cache = openBoardCache(path, observation.lock, NO_STAKE);
    const commitStates = () => cache.commit(observation.merge);
    return {
      notes: [],
      flowActions: [],
      flowLines: [],
      proposal: null,
      commit: commitStates,
      commitStates,
      release: cache.release,
    };
  }

  if (explicitRaw !== undefined && explicitForge === undefined)
    rf.deferNow("board forge repository needs Python");
  const planRepos = views.flatMap(({ plan }) => (plan.repo === null ? [] : [plan.repo]));
  const ledger = ledgerReconcile(read.ledger, read.assets, planRepos, explicitForge, at, () =>
    checkoutOrigin(ctx.cwd, ctx.env),
  );
  admitCache(path, ledger.wanted.keys());
  const issueStates = prepareForgeStates(ctx, ledger.wanted, opts, at, observation.merge(pre));
  const signatures = readIssueSignatures(ctx, opts, ledger.signatures, ledger.oldest);
  const mergeRefs = (latest: typeof pre) =>
    mergeIssueSignatures(
      issueStates.merge(observation.merge(latest)),
      signatures.seen,
      at,
      ledger.oldest,
    );
  const flow = rf.planFlow(ctx, pre, flowRecs, explicitRaw, at.micros, opts);
  const merged = mergeRefs(pre);
  const willLock =
    observation.lock || issueStates.lock || signatures.seen.length > 0 || flow.entries.size > 0;
  const cache = openBoardCache(path, willLock, {
    reports: signatures.seen.length > 0,
    reused: observation.reused || issueStates.reused,
    staged:
      signatures.seen.length > 0 ||
      flow.entries.size > 0 ||
      observation.changed ||
      issueStates.changed,
  });
  let ranking: ReturnType<Rank>;
  try {
    ranking = rank(
      views.map((view) => view.plan),
      at.iso,
      // Python ranks over the stored file, which a failed write leaves as it was.
      Buffer.from(pyDumps(cache.writable ? merged : pre)),
      read.lagIdsByPlan,
      read.ledger,
    );
  } catch (error) {
    cache.release();
    throw error;
  }
  return {
    notes: [
      ...[...signatures.incomplete].sort(),
      ...missingLedgerIssues(ledger.wanted, issueStates.states),
    ],
    flowActions: flow.rendered.actions,
    flowLines: [...flow.rendered.lines, ...ranking.lines],
    proposal: ranking.proposal,
    commitStates: () => {
      if (observation.lock) cache.commit(observation.merge);
    },
    commit: () =>
      cache.commit(
        (latest) => rf.mergeFlow(mergeRefs(latest), flow.entries, at.micros),
        signatures.seen.map(([repo]) => repo),
      ),
    release: cache.release,
  };
}
