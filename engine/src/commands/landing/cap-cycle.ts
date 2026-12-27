// Replay the ledger's reservations before using a verdict (orch_review_correction.replay_cycle).
import * as rev from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { pending, validate } from "./cap-eligibility.ts";
import { updateRange } from "./cap-update.ts";
import * as c from "./entry-l4b.ts";
import { PyValueError } from "./forge/errors.ts";
import type { RC } from "./node-reviews.ts";

type Row = rev.Row;
type Range = c.CapRange;
type Input = { rc: RC; seen: rev.CapHistory; ref: string; command: (...extra: string[]) => string };
const same = (a: Row, b: Row) => a.base === b.base && a.head === b.head;
const range = (row: Row): Range => ({ base: String(row.base), head: String(row.head) });
const invalid = (message: string): never => {
  throw new PyValueError(message);
};
const checked = (result: c.CapResult) =>
  result.tag === "facts"
    ? result
    : invalid(
        "restore consistent review-cap reservations and their original reviewer receipts, then rerun land-check",
      );

function reserve(
  observation: c.VersionObservation,
  spend: Row,
  origin: Range | null,
  coordinates: Range,
  cycle: string,
  close?: string,
): c.CapReservation {
  const { base, head } = coordinates;
  const { kind, error } = observation.transition(origin ?? spend, base, head);
  if (error || kind === "unknown") throw new Defer("cap version unavailable");
  const changed = kind === "patch-changed";
  if (origin && changed)
    invalid(
      close !== undefined
        ? `restore PR head ${origin.head} and rerun land-check, or ${close}`
        : "restore the first corrected range in the review ledger and rerun land-check",
    );
  const candidate = origin || changed ? "FIX" : "ORIGINAL";
  return { tag: "reservation", cycle, coordinates, candidate };
}

function cycleId(row: Row, active?: c.CapReservation) {
  const cycle: unknown = active?.cycle ?? (rev.truthy(row.cycle) ? row.cycle : row.ts);
  if (
    typeof cycle !== "string" ||
    !cycle ||
    (Object.hasOwn(row, "cycle") && row.cycle !== cycle) ||
    !rev.truthy(row.base) ||
    !rev.truthy(row.head)
  )
    return invalid("restore the original review-cap cycle and pinned range, then rerun land-check");
  return cycle;
}
function workerBinding(row: Row, reservation: c.CapReservation): c.CapBinding {
  const worker = rev.runKey(row.worker_run);
  const selection = rev.runKey(row.selection);
  if (worker === undefined || ((row.selection ?? null) !== null && selection === undefined))
    return invalid("restore the exact worker and selection IDs, then rerun land-check");
  return { tag: "binding", reservation, worker, selection: selection ?? "legacy:" + worker };
}
function spendWitness(spend: Row) {
  const run = String(rev.runKey(spend.run_id));
  return {
    run,
    coordinates: range(spend),
    patch: String(rev.truthy(spend.patch_id) ? spend.patch_id : spend.head),
    target: String(rev.truthy(spend.version_target) ? spend.version_target : spend.base),
  };
}
function replay(rows: readonly Row[], spend: Row, observation: c.VersionObservation) {
  const witness = spendWitness(spend);
  const events: c.CapEvidence[] = [];
  const emit = (event: c.CapEvent, evidence: c.CapObservation) =>
    events.push({
      position: events.length,
      receipt: String(events.length),
      action: { tag: "intent", event, evidence },
    });
  const slots = new Map<string, Row>();
  let active: c.CapReservation | undefined;
  let origin: Range | null = null;
  let versioned = false;
  let slot: Row = {};
  for (const row of rows) {
    if (row.decision !== "final-review")
      invalid("honor the existing cap decision and rerun review-round --cap");
    if (Object.hasOwn(row, "cap_v1")) {
      if (row.cap_v1 !== 1) invalid("restore version 1 review-cap snapshots and rerun land-check");
      versioned = true;
    } else if (versioned) continue;
    const cycle = cycleId(row, active);
    if (!active || !same(active.coordinates, row)) {
      active = reserve(observation, spend, origin, range(row), cycle);
      if (active.candidate === "FIX") origin ??= active.coordinates;
      emit("RESERVE_NEW", active);
    }
    if (
      versioned &&
      (!rev.sameRun(row.spend_run, witness.run) ||
        row.candidate !== active.candidate ||
        !rev.pyEquals(row.fix_origin ?? null, origin ? [origin.base, origin.head] : null))
    )
      invalid(
        "restore the original spend receipt and matching review-cap snapshots, then rerun land-check",
      );
    const key = JSON.stringify([row.base, row.head]);
    slot = slots.get(key) ?? {};
    if (rev.truthy(row.worker_run)) {
      emit(rev.truthy(slot.worker_run) ? "REPLAY_BINDING" : "BIND", workerBinding(row, active));
    } else if (rev.truthy(slot.worker_run)) continue;
    slots.set(key, row);
    slot = row;
  }
  return { facts: checked(c.foldCap(witness, events)), slots, slot };
}

function nonblocking(row: Row, options: Row) {
  if (rev.truthy(row.unexecuted) || !["clean", "findings"].includes(String(row.result)))
    return false;
  const kinds = Object.keys(rev.projectedCounts(row, options) ?? {});
  const allowed = options.after_cap_nonblocking;
  return kinds.length
    ? Array.isArray(allowed) && kinds.every((k) => allowed.includes(k))
    : row.result === "clean";
}

function correction(input: Input, spend: Row, current: Range) {
  const { rc, seen, ref, command } = input;
  const env = rc.o.env;
  const git = rev.reviewGit(rc.exec, { cwd: rc.pre.repoDir, env, keepEnv: Object.keys(env) });
  const observation = new c.VersionObservation(git, rc.pre.repoDir, ref, { ...rc.pre.li.target });
  const { facts, slots, slot } = replay(seen.snapshots, spend, observation);
  const cycle = facts.active?.cycle;
  const matches = (r: Row) => rev.sameRun(r.run_id, slot.worker_run);
  if (seen.rounds.some((r) => rev.truthy(r.cap_cycle) && (r.cap_cycle !== cycle || !matches(r))))
    return invalid(
      "restore the bound final verdict and its original reservation, then rerun land-check",
    );
  const final = seen.rounds.find(
    (r) => rev.truthy(r.cap_decision) && !rev.capRebaseReceipt(r) && matches(r),
  );
  const close = command("--close-and-redesign");
  if (final) {
    const clean = final.cap_decision === "land";
    if (facts.fixOrigin && clean && !nonblocking(final, rc.pol.lp.options))
      invalid("corrected review has findings; " + close);
    if (
      !same(final, slot) ||
      rev.truthy(final.unexecuted) ||
      (slot.cap_v1 === 1 &&
        (final.cap_cycle !== cycle || (final.cap_selection ?? null) !== (slot.selection ?? null)))
    )
      invalid("restore the verdict for the exact bound review and rerun land-check");
    const binding = c.activeCapBinding(facts);
    if (!binding) throw new Defer("missing cap binding");
    const evidence = { tag: "verdict" as const, binding, receipt: String(final.run_id), clean };
    checked(c.transitionCap(facts, { tag: "intent", event: "RECORD", evidence }));
    if (clean && slot.cap_v1 === 1) validate(rc, spend, slot, final, !!facts.fixOrigin);
    return final;
  }
  if (cycle === undefined) return {};
  const propose = () => {
    if (same(slot, current)) return pending(rc, ref, spend, slot);
    const next = reserve(observation, spend, facts.fixOrigin, current, cycle, close);
    const proposed = checked(
      c.transitionCap(facts, { tag: "intent", event: "RESERVE_NEW", evidence: next }),
    );
    const stored = c.activeCapBinding(proposed);
    if (stored)
      checked(c.transitionCap(proposed, { tag: "intent", event: "BIND", evidence: stored }));
    const prior = slots.get(JSON.stringify([current.base, current.head]));
    if (rev.truthy(prior?.worker_run))
      return command("--base", current.base, "--head", current.head);
    return pending(rc, ref, spend, prior ?? current);
  };
  return propose();
}

type Recovery = { reason: null; final: Row } | { reason: string; action: string };
export function recoverCycle(input: Input, spend: Row, current: Range): Recovery {
  try {
    const result = correction(input, spend, current);
    return typeof result === "string"
      ? { reason: "post-cap-correction-pending", action: result }
      : { reason: null, final: result };
  } catch (error) {
    if (!(error instanceof PyValueError)) throw error;
    return { reason: "post-cap-correction-invalid", action: error.message };
  }
}

export function afterRebase(
  rc: RC,
  git: rev.Git,
  ref: string,
  seen: rev.CapHistory,
  base: string,
  head: string,
): ReturnType<typeof updateRange> {
  const observation = new c.VersionObservation(git, rc.pre.repoDir, ref);
  const result = observation.transition(seen.final, base, head);
  if (result.error || result.kind !== "base-update-preserving-patch" || !result.headMoved)
    throw new Defer("cap patch range");
  if (typeof seen.final.implementer !== "string") throw new Defer("cap author name");
  return updateRange(rc, seen, base, head);
}
