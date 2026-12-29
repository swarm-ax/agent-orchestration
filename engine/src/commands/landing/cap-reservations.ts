// Shared reservation history for select and landing. Each reader supplies its patch comparison.
import { truthy, type Row } from "../review/projection.ts";
import { runKey, sameRun } from "../review/resolutions.ts";
import { pyEquals } from "../review/values.ts";
import * as c from "./cap-state.ts";
import { PyValueError } from "./forge/errors.ts";

/** The ordered review-cap projection shared by select and dispatch-check. */
export const CAP_FIELDS = (
  "event repo ref ref_identity ts exact_run " +
  "decision base head worker_run selection cycle cap_v1 spend_run candidate fix_origin"
).split(" ");

type Range = c.CapRange;
export const same = (a: Row, b: Row): boolean => a.base === b.base && a.head === b.head;
const range = (row: Row): Range => {
  const base = String(row.base);
  const head = String(row.head);
  c.checkCapIdentities([base, head]);
  return { base, head };
};
export const invalid = (message: string): never => {
  throw new PyValueError(message);
};
export const checked = (result: c.CapResult): c.CapFacts =>
  result.tag === "facts"
    ? result
    : invalid(
        "restore consistent review-cap reservations and their original reviewer receipts, then rerun land-check",
      );

export type PatchChanged = (prior: Row, base: string, head: string) => boolean;

export function reserve(
  patchChanged: PatchChanged,
  spend: Row,
  origin: Range | null,
  coordinates: Range,
  cycle: string,
  close?: string,
): c.CapReservation {
  const { base, head } = coordinates;
  const changed = patchChanged(origin ?? spend, base, head);
  if (origin && changed)
    invalid(
      close !== undefined
        ? `restore PR head ${origin.head} and rerun land-check, or ${close}`
        : "restore the first corrected range in the review ledger and rerun land-check",
    );
  const candidate = origin || changed ? "FIX" : "ORIGINAL";
  c.checkCapIdentities([cycle, base, head]);
  return { tag: "reservation", cycle, coordinates, candidate };
}

function cycleId(row: Row, active?: c.CapReservation) {
  const cycle: unknown = active?.cycle ?? (truthy(row.cycle) ? row.cycle : row.ts);
  if (
    typeof cycle !== "string" ||
    !cycle ||
    (Object.hasOwn(row, "cycle") && row.cycle !== cycle) ||
    !truthy(row.base) ||
    !truthy(row.head)
  )
    return invalid("restore the original review-cap cycle and pinned range, then rerun land-check");
  return cycle;
}
function workerBinding(row: Row, reservation: c.CapReservation): c.CapBinding {
  const worker = runKey(row.worker_run);
  const selection = runKey(row.selection);
  if (worker === undefined || ((row.selection ?? null) !== null && selection === undefined))
    return invalid("restore the exact worker and selection IDs, then rerun land-check");
  const chosen = selection ?? "legacy:" + worker;
  c.checkCapIdentities([chosen, worker]);
  return { tag: "binding", reservation, worker, selection: chosen };
}
function spendWitness(spend: Row) {
  const run = String(runKey(spend.run_id));
  const coordinates = range(spend);
  const patch = String(truthy(spend.patch_id) ? spend.patch_id : spend.head);
  const target = String(truthy(spend.version_target) ? spend.version_target : spend.base);
  c.checkCapIdentities([run, patch, target]);
  return { run, coordinates, patch, target };
}
export function replayReservations(
  rows: readonly Row[],
  spend: Row,
  patchChanged: PatchChanged,
): { facts: c.CapFacts; slots: Map<string, Row>; slot: Row } {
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
    const coords = range(row);
    if (!active || !same(active.coordinates, row)) {
      active = reserve(patchChanged, spend, origin, coords, cycle);
      if (active.candidate === "FIX") origin ??= active.coordinates;
      emit("RESERVE_NEW", active);
    }
    if (
      versioned &&
      (!sameRun(row.spend_run, witness.run) ||
        row.candidate !== active.candidate ||
        !pyEquals(row.fix_origin ?? null, origin ? [origin.base, origin.head] : null))
    )
      invalid(
        "restore the original spend receipt and matching review-cap snapshots, then rerun land-check",
      );
    const key = JSON.stringify([row.base, row.head]);
    slot = slots.get(key) ?? {};
    if (truthy(row.worker_run)) {
      emit(truthy(slot.worker_run) ? "REPLAY_BINDING" : "BIND", workerBinding(row, active));
    } else if (truthy(slot.worker_run)) continue;
    slots.set(key, row);
    slot = row;
  }
  return { facts: checked(c.foldCap(witness, events)), slots, slot };
}
