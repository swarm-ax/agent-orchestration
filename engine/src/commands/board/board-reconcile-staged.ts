import { checkoutOrigin } from "../../backlog/host-policy.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { admitCache, instantOf, prepareForgeStates } from "../plans/forge-cache.ts";
import { mergeIssueSignatures, readIssueSignatures } from "../plans/forge-reconcile.ts";
import * as rf from "./board-reconcile-flow.ts";
import { ledgerReconcile, missingLedgerIssues } from "./board-reconcile-ledger.ts";
import { admitBoardCache, saveBoardCache } from "./board-reconcile-lock.ts";
import type { BoardStatus, Rank, ReconcileResult } from "./board-view.ts";

export type ReconcileRead = {
  ctx: rf.ForgeContext;
  path: string;
  opts: rf.ForgeOpts;
  at: ReturnType<typeof instantOf>;
  pre: PyObject;
  wanted: ReadonlyMap<string, ReadonlySet<number>>;
  observation: ReturnType<typeof prepareForgeStates>;
  lagIdsByPlan: ReconcileResult["lagIdsByPlan"];
  explicitRaw: string | undefined;
  explicitForge: string | undefined;
  flowRecs: Parameters<typeof rf.planFlow>[2];
  assets: YamlMap | undefined;
  ledger: Parameters<typeof ledgerReconcile>[0];
  /** The board claims nudges before it saves, so nothing may defer from then on. */
  claims: boolean;
};
type Answer = Pick<ReconcileResult, "notes" | "flowLines" | "proposal">;

const NO_STAKE = { reports: false, confirmed: () => true, staged: false };

/** Whether a lookup without the cache sees what `seen` holds, some of it from the cache. */
function confirmedStates(
  read: ReconcileRead,
  wanted: ReadonlyMap<string, ReadonlySet<number>>,
  seen: ReturnType<typeof prepareForgeStates>,
): boolean {
  if (!seen.reused) return true;
  const { states } = prepareForgeStates(
    read.ctx,
    wanted,
    { ...read.opts, ttlSeconds: 0 },
    read.at,
    read.pre,
  );
  return (
    states.size === seen.states.size &&
    [...seen.states].every(([ref, state]) => states.get(ref) === state)
  );
}

export function prepareReconciliation(
  read: ReconcileRead,
  views: readonly BoardStatus[],
  rank: Rank,
  statesOnly: boolean,
): Answer & {
  flowActions: ReconcileResult["flowActions"];
  commitStates: () => void;
  /** Stores the observations; the answer Python gives instead when they could not be stored. */
  save: () => Answer | undefined;
} {
  const { ctx, path, opts, at, pre, observation, explicitRaw, explicitForge, flowRecs } = read;
  if (statesOnly) {
    // The answer shows no state, so a failed write changes nothing in it.
    if (observation.lock) admitBoardCache(path, NO_STAKE);
    return {
      notes: [],
      flowActions: [],
      flowLines: [],
      proposal: null,
      commitStates: () => {
        if (observation.lock) saveBoardCache(path, observation.merge);
      },
      save: () => undefined,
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
  const cache = willLock
    ? admitBoardCache(path, {
        reports: signatures.seen.length > 0,
        confirmed: () =>
          confirmedStates(read, read.wanted, observation) &&
          confirmedStates(read, ledger.wanted, issueStates),
        staged:
          signatures.seen.length > 0 ||
          flow.entries.size > 0 ||
          observation.changed ||
          issueStates.changed,
      })
    : { locks: false, writable: true };
  const notesOf = (unwritten: readonly string[]): string[] => {
    const incomplete = new Set(signatures.incomplete);
    for (const repo of unwritten) incomplete.add(`forge reconciliation incomplete for ${repo}`);
    return [...[...incomplete].sort(), ...missingLedgerIssues(ledger.wanted, issueStates.states)];
  };
  const answer = (source: typeof pre): Answer => {
    const ranking = rank(
      views.map((view) => view.plan),
      at.iso,
      Buffer.from(pyDumps(source)),
      read.lagIdsByPlan,
      read.ledger,
    );
    return {
      notes: notesOf([]),
      flowLines: [...flow.rendered.lines, ...ranking.lines],
      proposal: ranking.proposal,
    };
  };
  // Python ranks over the stored file, which a failed write leaves as it was.
  const first = answer(cache.writable ? merged : pre);
  const repos = signatures.seen.map(([repo]) => repo);
  const unsaved = read.claims && cache.locks ? answer(pre) : undefined;
  return {
    notes: first.notes,
    flowLines: first.flowLines,
    proposal: first.proposal,
    flowActions: flow.rendered.actions,
    commitStates: () => {
      if (observation.lock && cache.locks) saveBoardCache(path, observation.merge);
    },
    save: () => {
      if (!cache.locks) return undefined;
      const saved = saveBoardCache(
        path,
        (latest) => rf.mergeFlow(mergeRefs(latest), flow.entries, at.micros),
        repos,
      );
      if (saved.stored) return undefined;
      const late = unsaved ?? answer(pre);
      return { ...late, notes: notesOf(saved.unwritten) };
    },
  };
}
