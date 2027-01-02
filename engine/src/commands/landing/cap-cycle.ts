// Replay the ledger's reservations before using a verdict (orch_review_correction.replay_cycle).
import * as rev from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { pending, validate } from "./cap-eligibility.ts";
import { patchRefusal, requireLocalDiff } from "./cap-patch.ts";
import {
  same,
  invalid,
  checked,
  reserve,
  replayReservations,
  type PatchChanged,
} from "./cap-reservations.ts";
import { updateRange } from "./cap-update.ts";
import * as c from "./entry-l4b.ts";
import { PyValueError } from "./forge/errors.ts";
import type { RC } from "./node-reviews.ts";
import { probeReplay } from "./replay-probe.ts";

type Row = rev.Row;
type Range = c.CapRange;
type Input = { rc: RC; seen: rev.CapHistory; ref: string; command: (...extra: string[]) => string };

function nonblocking(row: Row, options: Row) {
  if (rev.truthy(row.unexecuted) || !["clean", "findings"].includes(String(row.result)))
    return false;
  const kinds = Object.keys(rev.projectedCounts(row, options) ?? {});
  const allowed = options.after_cap_nonblocking;
  return kinds.length
    ? Array.isArray(allowed) && kinds.every((k) => allowed.includes(k))
    : row.result === "clean";
}

function cycleOf({ rc, seen, ref }: Input, spend: Row) {
  const env = rc.o.env;
  const git = rev.reviewGit(rc.exec, { cwd: rc.pre.repoDir, env, keepEnv: Object.keys(env) });
  const { branch, remote, tip } = rc.pre.li.target;
  const target = { branch, remote, tip };
  const observation = new c.VersionObservation(git, rc.pre.repoDir, ref, target, { env });
  const patchChanged: PatchChanged = (prior, base, head) => {
    const { kind, error } = observation.transition(prior, base, head, { allowUnionConflict: true });
    if (error)
      return invalid(
        `missing ${error.missing} for ${error.endpoints.join(" ")}; ${error.recovery} and retry`,
      );
    return kind === "patch-changed";
  };
  return { patchChanged, ...replayReservations(seen.snapshots, spend, patchChanged) };
}

/** The final round of the active slot. An inconsistent record raises Python's `ValueError`.
 * @public Its replay cases import it. */
export function recordedVerdict(
  rounds: readonly Row[],
  { facts, slot }: Pick<ReturnType<typeof replayReservations>, "facts" | "slot">,
  options: Row,
  close: string,
): Row | undefined {
  const cycle = facts.active?.cycle;
  const matches = (r: Row) => rev.sameRun(r.run_id, slot.worker_run);
  if (rounds.some((r) => rev.truthy(r.cap_cycle) && (r.cap_cycle !== cycle || !matches(r))))
    return invalid(
      "restore the bound final verdict and its original reservation, then rerun land-check",
    );
  const final = rounds.find(
    (r) => rev.truthy(r.cap_decision) && !rev.capRebaseReceipt(r) && matches(r),
  );
  if (final) {
    const clean = final.cap_decision === "land";
    if (facts.fixOrigin && clean && !nonblocking(final, options))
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
  }
  return final;
}

function correction(input: Input, spend: Row, current: Range) {
  const { rc, seen, ref, command } = input;
  const replayed = cycleOf(input, spend);
  const { patchChanged, facts, slots, slot } = replayed;
  const cycle = facts.active?.cycle;
  const close = command("--close-and-redesign");
  const final = recordedVerdict(seen.rounds, replayed, rc.pol.lp.options, close);
  if (final) {
    if (final.cap_decision === "land" && slot.cap_v1 === 1)
      validate(rc, spend, slot, final, !!facts.fixOrigin);
    return final;
  }
  if (cycle === undefined) return {};
  const propose = () => {
    if (same(slot, current)) return pending(rc, ref, spend, slot);
    const next = reserve(patchChanged, spend, facts.fixOrigin, current, cycle, close);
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
  command: Input["command"],
): ReturnType<typeof updateRange> {
  const old = { base: String(seen.final.base), head: String(seen.final.head) };
  const refusal = (replayed: boolean) =>
    patchRefusal(rc, old, { base, head }, command("--close-and-redesign"), replayed);
  let changed: ReturnType<typeof refusal> | undefined;
  if ([old.base, old.head, base, head].every(rev.isCommitSha)) {
    const a = rev.uniqueMergeBase(git, old.base, old.head);
    const b = rev.uniqueMergeBase(git, base, head);
    if (a !== undefined && old.base !== a) requireLocalDiff(git, old, rc.o.env);
    if (b !== undefined && base !== b) requireLocalDiff(git, { base, head }, rc.o.env);
    if (
      a !== undefined &&
      b !== undefined &&
      a !== b &&
      git(["merge-base", "--is-ancestor", a, b]).code === 0
    ) {
      const probe = probeReplay(
        git,
        { base: a, head: old.head },
        { base: b, head },
        {
          allowUnionConflict: true,
          proveChange: true,
        },
      );
      // Only Git's own merge can confirm this one.
      if (probe === false) throw new Defer("cap patch range");
      // Read both patches first, so one that cannot be read defers without a replay.
      if (probe === "changed") changed = refusal(false);
    }
  }
  const observation = new c.VersionObservation(git, rc.pre.repoDir, ref, null, { env: rc.o.env });
  const result = observation.transition(seen.final, base, head, { allowUnionConflict: true });
  if (result.error) {
    const { missing, endpoints, recovery } = result.error;
    const retry = command("--base", base, "--head", head).slice("run ".length);
    return {
      reason: "post-cap-range-unavailable",
      action: `missing ${missing} for ${endpoints.join(" ")}; ${recovery}; retry ${retry}`,
    };
  }
  if (
    !result.headMoved ||
    (result.kind !== "base-update-preserving-patch" && result.kind !== "base-update-union-conflict")
  ) {
    if (changed) return changed;
    // A forward replay ran, so its object store is in place.
    return refusal(result.replay?.forward === true);
  }
  if (typeof seen.final.implementer !== "string") throw new Defer("cap author name");
  return updateRange(rc, seen, base, head);
}
