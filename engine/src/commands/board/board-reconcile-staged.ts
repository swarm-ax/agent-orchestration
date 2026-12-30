import { checkoutOrigin } from "../../backlog/host-policy.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { admitCache, instantOf, prepareForgeStates } from "../plans/forge-cache.ts";
import { mergeIssueSignatures, readIssueSignatures } from "../plans/forge-reconcile.ts";
import * as rf from "./board-reconcile-flow.ts";
import { ledgerReconcile, missingLedgerIssues } from "./board-reconcile-ledger.ts";
import { commitBoardCache } from "./board-reconcile-lock.ts";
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
  assets: YamlMap | undefined;
  ledger: Parameters<typeof ledgerReconcile>[0];
};

export function prepareReconciliation(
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
  const commitStates = commitBoardCache(path, observation.lock, observation.merge);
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
  const ranking = rank(
    views.map((view) => view.plan),
    at.iso,
    Buffer.from(pyDumps(mergeRefs(pre))),
    read.ledger,
  );
  const willLock =
    observation.lock || issueStates.lock || signatures.seen.length > 0 || flow.entries.size > 0;
  return {
    states: observation.states,
    notes: [
      ...[...signatures.incomplete].sort(),
      ...missingLedgerIssues(ledger.wanted, issueStates.states),
    ],
    flowActions: flow.rendered.actions,
    flowLines: [...flow.rendered.lines, ...ranking.lines],
    proposal: ranking.proposal,
    commitStates,
    commit: commitBoardCache(
      path,
      willLock,
      (latest) => rf.mergeFlow(mergeRefs(latest), flow.entries, at.micros),
      signatures.seen.map(([repo]) => repo),
    ),
  };
}
