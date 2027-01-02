import { checkoutOrigin } from "../../backlog/host-policy.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { sameItem } from "../landing/forge/py-value.ts";
import { admitCache, type Instant, prepareForgeStates } from "../plans/forge-cache.ts";
import {
  applyIssueSignatures,
  readIssueSignatures,
  type SignatureRead,
} from "../plans/forge-reconcile.ts";
import * as rf from "./board-reconcile-flow.ts";
import { ledgerReconcile, missingLedgerIssues } from "./board-reconcile-ledger.ts";
import { admitBoardCache, saveBoardCache } from "./board-reconcile-lock.ts";
import type { BoardStatus, Rank, ReconcileResult } from "./board-view.ts";

export type ReconcileRead = {
  ctx: rf.ForgeContext;
  path: string;
  opts: rf.ForgeOpts;
  at: Instant;
  pre: PyObject;
  wanted: ReadonlyMap<string, ReadonlySet<number>>;
  observation: ReturnType<typeof prepareForgeStates>;
  lagIdsByPlan: ReconcileResult["lagIdsByPlan"];
  explicitRaw: string | undefined;
  explicitForge: string | undefined;
  flowRecs: Parameters<typeof rf.planFlow>[2];
  assets: Parameters<typeof ledgerReconcile>[1];
  ledger: Parameters<typeof ledgerReconcile>[0];
};
type Answer = Pick<ReconcileResult, "notes" | "flowLines" | "proposal">;
type Obs = ReturnType<typeof prepareForgeStates>;
const NO_STAKE = { reports: false, confirmed: () => true, staged: false };
const diff = (fn: (l: PyObject) => PyObject) => (l: PyObject) => {
  const next = fn(l);
  return sameItem(next, l) ? undefined : next;
};
const confirmed = (r: ReconcileRead, w: ReconcileRead["wanted"], s: Obs): boolean => {
  if (!s.reused) return true;
  const opts = { ...r.opts, ttlSeconds: 0 };
  const live = prepareForgeStates(r.ctx, w, opts, r.at, r.pre).states;
  return live.size === s.states.size && [...s.states].every(([k, v]) => live.get(k) === v);
};

type Rerank = NonNullable<ReturnType<Rank>["rerank"]>;
const checkStates = (
  rerank: Rerank,
  expected: PyObject,
  bases: readonly PyObject[],
  sigs: SignatureRead["seen"],
  apply: (l: PyObject, s: SignatureRead["seen"]) => PyObject,
): void => {
  const checked: PyObject[] = [expected];
  const check = (s: PyObject): void => {
    if (checked.some((c) => sameItem(c, s))) return;
    checked.push(s);
    rerank(Buffer.from(pyDumps(s)));
  };
  const preSigs: PyObject[] = [];
  for (const s of bases) if (!preSigs.some((p) => sameItem(p, s))) preSigs.push(s);
  for (const b of preSigs) {
    check(b);
    if (sigs.length === 0) continue;
    check(apply(b, sigs));
    if (sigs.length < 2) continue;
    let cur = b;
    for (const sig of sigs) {
      check(apply(b, [sig]));
      check((cur = apply(cur, [sig])));
    }
  }
};

const savePhases = (
  r: Pick<ReconcileRead, "path" | "pre" | "observation" | "at">,
  issueStates: Obs,
  sigs: SignatureRead["seen"],
  flow: ReturnType<typeof rf.planFlow>,
  oldest: string | undefined,
): { actual: PyObject; unwritten: string[] } => {
  let actual = r.pre;
  for (const s of [r.observation, issueStates])
    if (s.lock) actual = saveBoardCache(r.path, diff(s.merge)).written ?? actual;
  const unwritten: string[] = [];
  for (const sig of sigs) {
    const saved = saveBoardCache(r.path, (latest) => {
      const out = applyIssueSignatures(latest, [sig], r.at, oldest);
      return out.changed.length > 0 ? out.cache : undefined;
    });
    if (!saved.stored) unwritten.push(sig[0]);
    actual = saved.written ?? actual;
  }
  if (flow.entries.size > 0)
    saveBoardCache(
      r.path,
      diff((l) => rf.mergeFlow(l, flow.entries, r.at.micros)),
    );
  return { actual, unwritten };
};

/** Stage all `board --reconcile` reads and save each cache phase in Python's exact order. */
export function preparePreference(
  read: ReconcileRead,
  views: readonly BoardStatus[],
  rank: Rank,
  statesOnly: boolean,
): Answer & {
  flowActions: ReconcileResult["flowActions"];
  commitStates: () => void;
  save: () => Answer | undefined;
} {
  const { ctx, path, opts, at, pre, observation, explicitRaw, explicitForge, flowRecs } = read;
  const saveObs = () => saveBoardCache(path, diff(observation.merge));
  if (statesOnly) {
    if (observation.lock) admitBoardCache(path, NO_STAKE);
    const commitStates = () => {
      if (observation.lock) saveObs();
    };
    return {
      notes: [],
      flowActions: [],
      flowLines: [],
      proposal: null,
      commitStates,
      save: () => undefined,
    };
  }
  if (explicitRaw !== undefined && explicitForge === undefined)
    rf.deferNow("board forge repository needs Python");
  const planRepos = views.flatMap(({ plan }) => (plan.repo === null ? [] : [plan.repo]));
  const origin = () => checkoutOrigin(ctx.cwd, ctx.env);
  const ledger = ledgerReconcile(read.ledger, read.assets, planRepos, explicitForge, at, origin);
  admitCache(path, ledger.wanted.keys());
  const obsMerged = observation.merge(pre);
  const issueStates = prepareForgeStates(ctx, ledger.wanted, opts, at, obsMerged, pre);
  const signatures = readIssueSignatures(ctx, opts, ledger.signatures, ledger.oldest);
  const after = issueStates.merge(obsMerged);
  const merged = applyIssueSignatures(after, signatures.seen, at, ledger.oldest).cache;
  const flow = rf.planFlow(ctx, pre, flowRecs, explicitRaw, at.micros, opts);
  const sigs = signatures.seen;
  const hasSig = sigs.length > 0;
  const willLock = observation.lock || issueStates.lock || hasSig || flow.entries.size > 0;
  const needLock = hasSig || flow.entries.size > 0 || observation.changed || issueStates.changed;
  const confirmedAll = () =>
    confirmed(read, read.wanted, observation) && confirmed(read, ledger.wanted, issueStates);
  const staged = needLock || observation.reused || issueStates.reused;
  const cache = willLock
    ? admitBoardCache(path, { reports: hasSig, confirmed: confirmedAll, staged })
    : { locks: false, writable: true };
  const notesOf = (unwritten: readonly string[]) => {
    const inc = new Set(signatures.incomplete);
    for (const r of unwritten) inc.add(`forge reconciliation incomplete for ${r}`);
    return [...[...inc].sort(), ...missingLedgerIssues(ledger.wanted, issueStates.states)];
  };
  const expected = cache.writable ? merged : pre;
  const plans = views.map((v) => v.plan);
  const first = rank(plans, at.iso, Buffer.from(pyDumps(expected)), read.lagIdsByPlan, read.ledger);
  if (cache.locks && first.rerank !== undefined) {
    const bases = [pre, obsMerged, after, ...(issueStates.lock ? [issueStates.merge(pre)] : [])];
    checkStates(
      first.rerank,
      expected,
      bases,
      sigs,
      (l, s) => applyIssueSignatures(l, s, at, ledger.oldest).cache,
    );
  }
  const save = (): Answer | undefined => {
    if (!cache.locks) return undefined;
    const { actual, unwritten } = savePhases(read, issueStates, sigs, flow, ledger.oldest);
    const same = sameItem(actual, expected);
    if (unwritten.length === 0 && same) return undefined;
    const ranked = same || !first.rerank ? first : first.rerank(Buffer.from(pyDumps(actual)));
    const flowLines = [...flow.rendered.lines, ...ranked.lines];
    return { notes: notesOf(unwritten), flowLines, proposal: ranked.proposal };
  };
  const commitStates = () => {
    if (observation.lock && cache.locks) saveObs();
  };
  return {
    notes: notesOf([]),
    flowActions: flow.rendered.actions,
    flowLines: [...flow.rendered.lines, ...first.lines],
    proposal: first.proposal,
    commitStates,
    save,
  };
}
