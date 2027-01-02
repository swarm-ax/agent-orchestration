import { checkoutOrigin } from "../../backlog/host-policy.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import { isDict, type PyJson, type PyObject } from "../landing/forge/py-json.ts";
import { sameItem } from "../landing/forge/py-value.ts";
import { admitCache, type Instant, prepareForgeStates } from "../plans/forge-cache.ts";
import {
  applyIssueSignatures,
  readIssueSignatures,
  type SignatureRead,
} from "../plans/forge-reconcile.ts";
import * as rf from "./board-reconcile-flow.ts";
import { ledgerReconcile, missingLedgerIssues } from "./board-reconcile-ledger.ts";
import {
  admitBoardCache,
  lockBoardCache,
  saveBoardCache,
  writeBoardCache,
} from "./board-reconcile-lock.ts";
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
type ApplySigs = (l: PyObject, s: SignatureRead["seen"]) => PyObject;

const checkStates = (
  rerank: Rerank,
  expected: PyObject,
  bases: readonly PyObject[],
  sigs: SignatureRead["seen"],
  apply: ApplySigs,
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
    for (let i = 0; i < sigs.length; i++) {
      const sig = sigs[i];
      if (sig === undefined) continue;
      check(apply(b, [sig]));
      check((cur = apply(cur, [sig])));
      if (sigs.length > 2)
        check(
          apply(
            b,
            sigs.filter((_, j) => j !== i),
          ),
        );
    }
  }
};

const validateReachable = (
  rerank: Rerank | undefined,
  expected: PyObject,
  base: PyObject,
  observation: Obs | undefined,
  issueStates: Obs,
  sigs: SignatureRead["seen"],
  apply: ApplySigs,
): void => {
  if (rerank === undefined) return;
  const obs = observation !== undefined && observation.lock ? observation.merge(base) : base;
  const after = issueStates.lock ? issueStates.merge(obs) : obs;
  const bases = [base, obs, after, ...(issueStates.lock ? [issueStates.merge(base)] : [])];
  checkStates(rerank, expected, bases, sigs, apply);
};

const saveRest = (
  path: string,
  start: PyObject,
  issueStates: Obs,
  sigs: SignatureRead["seen"],
  flow: ReturnType<typeof rf.planFlow>,
  at: Instant,
  oldest: string | undefined,
): { actual: PyObject; unwritten: string[] } => {
  let actual = start;
  if (issueStates.lock) {
    const next = diff(issueStates.merge)(actual);
    if (next !== undefined && writeBoardCache(path, next)) actual = next;
  }
  const unwritten: string[] = [];
  for (const sig of sigs) {
    const out = applyIssueSignatures(actual, [sig], at, oldest);
    if (out.changed.length === 0) continue;
    if (writeBoardCache(path, out.cache)) actual = out.cache;
    else unwritten.push(sig[0]);
  }
  if (flow.entries.size > 0) {
    const next = diff((l) => rf.mergeFlow(l, flow.entries, at.micros))(actual);
    if (next !== undefined) writeBoardCache(path, next);
  }
  return { actual, unwritten };
};

const repoEntry = (cache: PyObject, repo: string, n: number): PyJson | undefined => {
  const entries = cache.get(repo);
  return isDict(entries) ? entries.get(String(n)) : undefined;
};

/** Ledger refs that reused an unpersisted phase-1 observation and must be re-queried if phase 1 fails. */
const dependentRefs = (
  planWanted: ReconcileRead["wanted"],
  ledgerWanted: ReconcileRead["wanted"],
  pre: PyObject,
  obsMerged: PyObject,
): Map<string, Set<number>> => {
  const out = new Map<string, Set<number>>();
  ledgerWanted.forEach((nums, repo) => {
    const planNums = planWanted.get(repo);
    if (planNums === undefined) return;
    nums.forEach((n) => {
      if (!planNums.has(n)) return;
      if (sameItem(repoEntry(obsMerged, repo, n), repoEntry(pre, repo, n))) return;
      const set = out.get(repo) ?? new Set<number>();
      set.add(n);
      out.set(repo, set);
    });
  });
  return out;
};

const combineRetry = (initial: Obs, dependent: ReconcileRead["wanted"], retried: Obs): Obs => {
  const states = new Map(initial.states);
  dependent.forEach((nums, repo) => {
    nums.forEach((n) => {
      const key = `${repo}#${n}`;
      const next = retried.states.get(key);
      if (next === undefined) states.delete(key);
      else states.set(key, next);
    });
  });
  return {
    states,
    merge: (latest) => retried.merge(initial.merge(latest)),
    lock: initial.lock || retried.lock,
    changed: initial.changed || retried.changed,
    reused: initial.reused || retried.reused,
  };
};

const savePhases = (
  r: ReconcileRead,
  ledgerWanted: ReconcileRead["wanted"],
  dependent: ReconcileRead["wanted"],
  initialIssueStates: Obs,
  sigs: SignatureRead["seen"],
  flow: ReturnType<typeof rf.planFlow>,
  oldest: string | undefined,
  expected: PyObject,
  rerank: Rerank | undefined,
): { actual: PyObject; unwritten: string[]; issueStates: Obs } => {
  let actual = r.pre;
  let unwritten: string[] = [];
  let issueStates = initialIssueStates;
  let phase1Failed = false;
  const touched = [
    ...new Set([
      ...r.wanted.keys(),
      ...ledgerWanted.keys(),
      ...sigs.map(([repo]) => repo),
      ...(flow.entries.size > 0 ? ["_board_issue_flow"] : []),
    ]),
  ];
  const apply: ApplySigs = (l, s) => applyIssueSignatures(l, s, r.at, oldest).cache;
  const retryLedger = () => phase1Failed && dependent.size > 0 && r.opts.ttlSeconds > 0;

  const locked1 = lockBoardCache(r.path, () => {
    const latest = admitCache(r.path, touched);
    if (!sameItem(latest, r.pre))
      validateReachable(rerank, expected, latest, r.observation, issueStates, sigs, apply);
    actual = latest;
    if (r.observation.lock) {
      const next = diff(r.observation.merge)(actual);
      if (next !== undefined) {
        if (writeBoardCache(r.path, next)) actual = next;
        else phase1Failed = true;
      }
    }
    if (retryLedger()) return;
    const rest = saveRest(r.path, actual, issueStates, sigs, flow, r.at, oldest);
    actual = rest.actual;
    unwritten = rest.unwritten;
  });

  if (!locked1) {
    unwritten = sigs.map(([repo]) => repo);
    if (r.observation.changed && dependent.size > 0 && r.opts.ttlSeconds > 0)
      issueStates = combineRetry(
        issueStates,
        dependent,
        prepareForgeStates(r.ctx, dependent, r.opts, r.at, r.pre),
      );
    return { actual, unwritten, issueStates };
  }

  if (retryLedger()) {
    const retried = prepareForgeStates(r.ctx, dependent, r.opts, r.at, actual);
    issueStates = combineRetry(issueStates, dependent, retried);
    const locked2 = lockBoardCache(r.path, () => {
      const latest = admitCache(r.path, touched);
      validateReachable(rerank, expected, latest, undefined, issueStates, sigs, apply);
      const rest = saveRest(r.path, latest, issueStates, sigs, flow, r.at, oldest);
      actual = rest.actual;
      unwritten = rest.unwritten;
    });
    if (!locked2) unwritten = sigs.map(([repo]) => repo);
  }
  return { actual, unwritten, issueStates };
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
  const dependent = dependentRefs(read.wanted, ledger.wanted, pre, obsMerged);
  const issueStates = prepareForgeStates(ctx, ledger.wanted, opts, at, obsMerged);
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
  const notesOf = (unwritten: readonly string[], states: Obs["states"]) => {
    const inc = new Set(signatures.incomplete);
    for (const r of unwritten) inc.add(`forge reconciliation incomplete for ${r}`);
    return [...[...inc].sort(), ...missingLedgerIssues(ledger.wanted, states)];
  };
  const expected = cache.writable ? merged : pre;
  const plans = views.map((v) => v.plan);
  const first = rank(plans, at.iso, Buffer.from(pyDumps(expected)), read.lagIdsByPlan, read.ledger);
  if (cache.locks)
    validateReachable(
      first.rerank,
      expected,
      pre,
      observation,
      issueStates,
      sigs,
      (l, s) => applyIssueSignatures(l, s, at, ledger.oldest).cache,
    );
  const save = (): Answer | undefined => {
    if (!cache.locks) return undefined;
    const saved = savePhases(
      read,
      ledger.wanted,
      dependent,
      issueStates,
      sigs,
      flow,
      ledger.oldest,
      expected,
      first.rerank,
    );
    const same = sameItem(saved.actual, expected);
    if (saved.unwritten.length === 0 && same && saved.issueStates === issueStates) return undefined;
    const ranked = same || !first.rerank ? first : first.rerank(Buffer.from(pyDumps(saved.actual)));
    const flowLines = [...flow.rendered.lines, ...ranked.lines];
    return {
      notes: notesOf(saved.unwritten, saved.issueStates.states),
      flowLines,
      proposal: ranked.proposal,
    };
  };
  const commitStates = () => {
    if (observation.lock && cache.locks) saveObs();
  };
  return {
    notes: notesOf([], issueStates.states),
    flowActions: flow.rendered.actions,
    flowLines: [...flow.rendered.lines, ...first.lines],
    proposal: first.proposal,
    commitStates,
    save,
  };
}
