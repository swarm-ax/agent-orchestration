// O18-2: Node ports for post_cap_fix_review=once (orch_review_correction.py).
import { randomUUID } from "node:crypto";

import { acceptCorrectedVerdict } from "../../review-budget/verdict-reconcile.ts";
import {
  checked,
  invalid,
  replayReservations,
  reserve,
  same,
  type PatchChanged,
} from "../landing/cap-reservations.ts";
import { activeCapBinding, transitionCap, type CapFacts } from "../landing/cap-state.ts";
import {
  capTargetOptions,
  LandingError,
  optStr,
  orchCommand,
  type JsonObject,
  type Target,
} from "../landing/entry.ts";
import { VersionObservation } from "../landing/version-observation.ts";
import {
  buildUpdatedRangeAction,
  capCmd,
  defer,
  FILES,
  isStr,
  makeCorrectionGit,
  rangeImplementerFor,
  type CorrectionContext,
} from "./node-correction-authors.ts";
import { recordFinalVerdict, validateCorrectionCycle } from "./node-correction-validate.ts";
import * as rev from "./node-round-adapters.ts";
import { reviewTargetReader } from "./round-target-reader.ts";

export type { CorrectionContext };

export interface CorrectionPorts {
  readonly correctionPolicy: (options: rev.Row) => rev.Row | string;
  readonly prCoordinates: (ref: string) => string | undefined;
  readonly replayCycle: (
    ref: string,
    history: rev.CapHistory,
    options: rev.Row,
  ) => rev.CorrectionCycle;
  readonly validateCycle: (row: rev.Row, cycle: rev.Cycle, options: rev.Row) => string | undefined;
  readonly allowsDispatchBinding: (
    cycle: rev.CorrectionCycle,
    selection: string,
    run: string,
  ) => boolean;
  readonly acceptVerdict: (cycle: rev.Cycle, row: rev.Row, options: rev.Row) => rev.Row | string;
  readonly projectCap: (facts: unknown, selection: unknown) => string;
  readonly rangeImplementer: (ref: string, spend: rev.Row, base: string, head: string) => string;
  readonly updatedRangeAction: (
    ref: string,
    spend: rev.Row,
    base: unknown,
    head: unknown,
    selectionOnly: boolean,
  ) => string;
}

type Row = rev.Row;
type FactBox = { store: (f: CapFacts) => number; load: (h: unknown) => CapFacts };

function allowsDispatchBinding(
  facts: CapFacts,
  slot: Row,
  selection: string,
  worker: string,
): boolean {
  const reservation = facts.active ?? defer("missing active reservation");
  return (
    transitionCap(facts, {
      tag: "intent",
      event: rev.truthy(slot.worker_run) ? "REPLAY_BINDING" : "BIND",
      evidence: { tag: "binding", reservation, selection, worker },
    }).tag === "facts"
  );
}

/** `orch_gate_projection.project_cap`: next action for the active reservation slot. */
function projectCap(facts: CapFacts, selection: unknown): string {
  if (facts.closed || (facts.verdict !== null && !facts.verdict.clean)) return "redesign";
  if (facts.verdict !== null) return "continue";
  if (facts.active === null) return "cap";
  if (activeCapBinding(facts) !== null) return "review";
  return rev.truthy(selection) ? "dispatch" : "recover";
}

function checkCoords(
  ctx: CorrectionContext,
  git: rev.Git,
  target: Target,
  ref: string,
): readonly [string, string] {
  const reviewable = target.fresh && target.error === "" && target.rangeError === "";
  const head = optStr(ctx.a, "head");
  const rawRisk = optStr(ctx.a, "risk");
  const risk = isStr(rawRisk) ? rawRisk : "high";
  const retryArgs = ["--repo", ctx.root, "--repo-name", ctx.repo, "--ref", ref, "--risk", risk];
  const retry = orchCommand(ctx.a, "land-check", retryArgs, FILES);
  const tip = target.tip ?? undefined;
  const staleHead =
    !isStr(head) ||
    target.kind === "head" ||
    !rev.isCommitSha(head) ||
    (isStr(tip) && rev.uniqueMergeBase(git, head, tip) === head);
  if (staleHead)
    return invalid(
      `local checkout cannot establish PR freshness; run ${retry} --head "$PR_HEAD" with the current PR SHA`,
    );
  if (!reviewable || target.moved || !isStr(tip)) {
    const fetch = ["git", "-C", ctx.root, "fetch", "--all"].map(rev.shellQuote).join(" ");
    return invalid(`run ${fetch}, repair target Review-options and rerun ${retry} --head ${head}`);
  }
  const [base, supplied] = [rev.uniqueMergeBase(git, tip, head), optStr(ctx.a, "base")];
  const badBase =
    isStr(supplied) &&
    (!rev.isCommitSha(supplied) || rev.uniqueMergeBase(git, supplied, head) !== base);
  if (base === undefined || badBase)
    return invalid(`recover the full PR range with ${retry} --head ${head}`);
  return [base, head] as const;
}

function replayWithTarget(
  ctx: CorrectionContext,
  git: rev.Git,
  target: Target,
  box: FactBox,
  ref: string,
  history: rev.CapHistory,
  options: Row,
): rev.CorrectionCycle {
  const [base, head] = checkCoords(ctx, git, target, ref);
  const counts = rev.numberedRounds(history.rounds, options);
  const spend =
    history.rounds.find(
      (r, i) => (counts[i] ?? 0) >= Number(options.max_rounds) && !rev.truthy(r.cap_decision),
    ) ?? {};
  const spendRun = rev.runKey(spend.run_id);
  const spendOk =
    spendRun !== undefined &&
    rev.truthy(spend.base) &&
    rev.truthy(spend.head) &&
    rev.truthy(spend.implementer);
  if (!spendOk)
    return invalid(
      "restore the ordinary review that exhausted max_rounds with its full range and implementer, then retry",
    );
  const obs = new VersionObservation(git, ctx.root, ref, {
    branch: target.branch,
    tip: target.tip,
    remote: target.remote,
  });
  const patchChanged: PatchChanged = (prior, b, hd) => {
    const r = obs.transition(prior, b, hd, { allowUnionConflict: true });
    if (r.error !== null)
      return invalid(
        `missing ${r.error.missing} for ${r.error.endpoints.join(" ")}; ${r.error.recovery} and retry`,
      );
    return r.kind === "patch-changed";
  };
  const { facts, slots, slot } = replayReservations(history.snapshots, spend, patchChanged);
  const [cycleId, matches] = [
    facts.active?.cycle,
    (r: Row) => rev.sameRun(r.run_id, slot.worker_run),
  ];
  if (
    history.rounds.some((r) => rev.truthy(r.cap_cycle) && (r.cap_cycle !== cycleId || !matches(r)))
  )
    return invalid(
      "restore the bound final verdict and its original reservation, then rerun land-check",
    );
  const final =
    history.rounds.find(
      (r) => rev.truthy(r.cap_decision) && !rev.capRebaseReceipt(r) && matches(r),
    ) ?? {};
  const close = capCmd(ctx.a, ref, ctx.repo, ctx.root, "--close-and-redesign");
  if (rev.truthy(final)) {
    const recorded = recordFinalVerdict(facts, slot, final, options, close);
    return { facts: box.store(recorded), spend, slot, final, changed: false };
  }
  if (facts.active !== null && same(facts.active.coordinates, { base, head }))
    return { facts: box.store(facts), spend, slot, final: {}, changed: false };
  const nextCycle = cycleId ?? randomUUID().replaceAll("-", "");
  const next = reserve(
    patchChanged,
    spend,
    facts.fixOrigin,
    { base, head },
    nextCycle,
    `run ${close}`,
  );
  let nextFacts = checked(
    transitionCap(facts, { tag: "intent", event: "RESERVE_NEW", evidence: next }),
  );
  const stored = activeCapBinding(nextFacts);
  if (stored !== null)
    nextFacts = checked(
      transitionCap(nextFacts, { tag: "intent", event: "BIND", evidence: stored }),
    );
  const fix = nextFacts.fixOrigin;
  const nextSlot: Row = slots.get(JSON.stringify([base, head])) ?? {
    event: "review-cap",
    repo: ctx.repo,
    ref,
    decision: "final-review",
    cycle: nextCycle,
    cap_v1: 1,
    spend_run: spendRun,
    candidate: next.candidate,
    fix_origin: fix ? [fix.base, fix.head] : null,
    base,
    head,
  };
  return { facts: box.store(nextFacts), spend, slot: nextSlot, final: {}, changed: true };
}

/** Build all correction hooks shared by `nodeCapHooks` and `nodeCapDecideHooks`. */
export function createCorrectionPorts(ctx: CorrectionContext): CorrectionPorts {
  const git = makeCorrectionGit(ctx.root, ctx.env);
  const factMap = new Map<number, CapFacts>();
  let nextId = 1;
  const box: FactBox = {
    store: (f) => {
      const id = nextId++;
      factMap.set(id, f);
      return id;
    },
    load: (h) => (typeof h === "number" ? factMap.get(h) : undefined) ?? defer("missing cap facts"),
  };
  let cachedTarget: Target | undefined = ctx.initialTarget?.gathered as Target | undefined;
  const getTarget = (): Target =>
    (cachedTarget ??= reviewTargetReader(ctx.root, ctx.assets.map, ctx.env, () => undefined).gather(
      ctx.a,
      null,
    ));
  const rangeImplementer = (ref: string, spend: Row, base: string, head: string): string =>
    rangeImplementerFor(ctx, git, ref, spend, base, head);
  const updatedRangeAction = (
    ref: string,
    spend: Row,
    base: unknown,
    head: unknown,
    selOnly: boolean,
  ): string => buildUpdatedRangeAction(ctx, git, ref, spend, base, head, selOnly);
  const pendingText = (ref: string, repo: string, cycle: rev.CorrectionCycle): string =>
    cycle.changed && rev.truthy(cycle.slot.worker_run)
      ? `run ${capCmd(ctx.a, ref, repo, ctx.root, "--base", String(cycle.slot.base), "--head", String(cycle.slot.head))}`
      : rev.pendingCorrection({
          a: ctx.a,
          root: ctx.root,
          repo,
          ref,
          slot: cycle.slot,
          action: (sel) => projectCap(box.load(cycle.facts), sel),
          select: (b, hd) => updatedRangeAction(ref, cycle.spend, b, hd, true),
          implementer: (b, hd) => rangeImplementer(ref, cycle.spend, b, hd),
        });

  return {
    correctionPolicy: (options: Row): Row | string => {
      const [target, cmd] = [getTarget(), optStr(ctx.a, "cmd")];
      if (
        isStr(target.skillHold) &&
        (cmd === undefined || cmd === "review-round" || cmd === "dispatch-check")
      )
        throw new rev.SkillVersionHold(target.skillHold);
      try {
        const readOpts = (p: JsonObject) =>
          rev.reviewOptions(ctx.assets, p) as unknown as JsonObject;
        const verified = capTargetOptions(ctx.assets.map, target, readOpts);
        return verified.post_cap_fix_review === "once"
          ? verified
          : { ...options, post_cap_fix_review: "never" };
      } catch (error) {
        if (error instanceof LandingError) return error.message;
        throw error;
      }
    },
    prCoordinates: (ref: string): string | undefined => {
      try {
        checkCoords(ctx, git, getTarget(), ref);
        return undefined;
      } catch (error) {
        if (error instanceof rev.PyValueError) return error.message;
        throw error;
      }
    },
    replayCycle: (ref: string, history: rev.CapHistory, options: Row): rev.CorrectionCycle =>
      replayWithTarget(ctx, git, getTarget(), box, ref, history, options),
    validateCycle: (row: Row, rawCycle: rev.Cycle, options: Row): string | undefined =>
      validateCorrectionCycle(ctx, git, getTarget, box.load, pendingText, row, rawCycle, options),
    allowsDispatchBinding: (cycle, selection, run) =>
      allowsDispatchBinding(box.load(cycle.facts), cycle.slot, selection, run),
    acceptVerdict: (rawCycle: rev.Cycle, row: Row, options: Row): Row | string => {
      const copy: Record<string, unknown> = { ...row };
      try {
        acceptCorrectedVerdict(box.load((rawCycle as rev.CorrectionCycle).facts), copy, options);
      } catch (error) {
        if (error instanceof rev.PyValueError) return error.message;
        throw error;
      }
      return Object.hasOwn(copy, "carb_state")
        ? { cap_decision: copy.cap_decision, carb_state: copy.carb_state }
        : { cap_decision: copy.cap_decision };
    },
    projectCap: (facts: unknown, selection: unknown): string =>
      projectCap(box.load(facts), selection),
    rangeImplementer,
    updatedRangeAction,
  };
}
