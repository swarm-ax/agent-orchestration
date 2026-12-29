import { randomUUID } from "node:crypto";

import { rowToPyObject } from "../commands-dispatch/dispatch-ledger.ts";
import { PULL } from "../commands-dispatch/verdict-subject.ts";
import {
  CAP_FIELDS,
  checked,
  type PatchChanged,
  replayReservations,
  reserve,
  same,
} from "../commands/landing/cap-reservations.ts";
import { activeCapBinding, type CapFacts, transitionCap } from "../commands/landing/cap-state.ts";
import { orchCommand } from "../commands/landing/command.ts";
import {
  capRebaseReceipt,
  type Git,
  isMap,
  pendingCorrection,
  projectedCounts,
  reviewRow,
  type Row,
  sameRun,
  truthy,
} from "../commands/review/entry.ts";
import {
  canonicalAuthor,
  correctionActionArgs as actionArgs,
  correctionAuthors,
  recoverSelection,
} from "./select-correction-authors.ts";
import {
  type CorrectionBudget,
  deferNow,
  unsupported,
  type Replay,
} from "./select-correction-policy.ts";
import { compareTrees, replayGit } from "./select-replay-git.ts";

type PyObject = Parameters<typeof reviewRow>[0];

const FILES = ["assets", "catalog", "ledger"];
const capCmd = (input: Replay, ref: string, repo: string, ...extra: string[]) =>
  orchCommand(
    actionArgs(input, ref),
    "review-round",
    ["--cap", "--ref", ref, "--repo-name", repo, "--repo-dir", input.root, ...extra],
    FILES,
  );

function nonblocking(row: Row, options: CorrectionBudget): boolean {
  if (truthy(row.unexecuted) || (row.result !== "clean" && row.result !== "findings")) return false;
  const projected = projectedCounts(row, options);
  if (!isMap(projected) || Object.keys(projected).length === 0) return row.result === "clean";
  return Object.keys(projected).every((kind) => options.after_cap_nonblocking.includes(kind));
}

function replayFinal(
  input: Replay,
  ref: string,
  repo: string,
  budget: CorrectionBudget,
  facts: CapFacts,
  slot: Row,
  final: Row,
  closed: boolean,
): string {
  const cycle = facts.active?.cycle;
  if (facts.fixOrigin && final.cap_decision === "land" && !nonblocking(final, budget))
    return "corrected review has findings; run " + capCmd(input, ref, repo, "--close-and-redesign");
  if (
    !same(final, slot) ||
    truthy(final.unexecuted) ||
    (slot.cap_v1 === 1 &&
      (final.cap_cycle !== cycle || (final.cap_selection ?? null) !== (slot.selection ?? null)))
  )
    return "restore the verdict for the exact bound review and rerun land-check";
  const binding = activeCapBinding(facts);
  if (!binding) return unsupported();
  const clean = final.cap_decision === "land";
  const evidence = { tag: "verdict" as const, binding, receipt: String(final.run_id), clean };
  checked(transitionCap(facts, { tag: "intent", event: "RECORD", evidence }));
  if (input.range.head === final.head || !clean || closed)
    return "rerun land-check for the recorded final verdict";
  return deferNow("review correction or range update");
}

const matchesRange = (row: Row, base: string, head: string): boolean =>
  row.base === base && row.head === head;

function replayPending(
  input: Replay,
  git: Git,
  ref: string,
  repo: string,
  spend: Row,
  patchChanged: PatchChanged,
  facts: CapFacts,
  slots: ReadonlyMap<string, Row>,
  slot: Row,
): string {
  const { base, head } = input.range;
  if (!matchesRange(slot, base, head)) {
    const changed = patchChanged(facts.fixOrigin ?? spend, base, head);
    if (facts.fixOrigin && changed)
      return (
        `restore PR head ${facts.fixOrigin.head} and rerun land-check, or run ` +
        capCmd(input, ref, repo, "--close-and-redesign")
      );
    const returned = slots.get(JSON.stringify([base, head]));
    if (returned !== undefined && truthy(returned.worker_run))
      return (
        "run " +
        capCmd(input, ref, repo, "--base", String(returned.base), "--head", String(returned.head))
      );
    return unsupported();
  }
  const implementer = canonicalAuthor(input, correctionAuthors(input, git, repo, spend).primary);
  return pendingCorrection({
    a: actionArgs(input, ref),
    root: input.root,
    repo,
    ref,
    slot,
    action: () => "review",
    select: () => unsupported(),
    implementer: () => implementer,
  });
}

function replayOpen(
  input: Replay,
  git: Git,
  spend: Row,
  run: string,
  repo: string,
  patchChanged: PatchChanged,
  { facts, slots, slot }: ReturnType<typeof replayReservations>,
): string | { reserved: true } {
  const { range, call } = input;
  const { base, head } = range;
  const { ref } = call;
  const current = matchesRange(slot, base, head);
  const existing = current ? slot : slots.get(JSON.stringify([base, head]));
  if (truthy(slot.worker_run) || truthy(existing?.worker_run))
    return replayPending(input, git, ref, repo, spend, patchChanged, facts, slots, slot);
  if (!PULL.test(ref)) return unsupported();
  let reserved = existing;
  if (!current) {
    const next = reserve(
      patchChanged,
      spend,
      facts.fixOrigin,
      { base, head },
      facts.active?.cycle ?? randomUUID().replaceAll("-", ""),
      "run " + capCmd(input, ref, repo, "--close-and-redesign"),
    );
    const proposed = checked(
      transitionCap(facts, { tag: "intent", event: "RESERVE_NEW", evidence: next }),
    );
    reserved ??= {
      event: "review-cap",
      repo,
      ref,
      decision: "final-review",
      cycle: next.cycle,
      cap_v1: 1,
      spend_run: run,
      candidate: next.candidate,
      fix_origin: proposed.fixOrigin ? [proposed.fixOrigin.base, proposed.fixOrigin.head] : null,
      base,
      head,
    };
  }
  if (!reserved) return unsupported();
  if ((call.runId ?? "") === "")
    return pendingCorrection({
      a: actionArgs(input, ref),
      root: input.root,
      repo,
      ref,
      slot: reserved,
      action: (selection) => (truthy(selection) ? "dispatch" : "recover"),
      select: () => recoverSelection(input, git, repo, spend),
      implementer: () => canonicalAuthor(input, correctionAuthors(input, git, repo, spend).primary),
    });
  if (typeof reserved.cycle !== "string" || reserved.cycle === "") return unsupported();
  const { names } = correctionAuthors(input, git, repo, spend);
  const stored = rowToPyObject(reserved);
  range.reservation = new Map();
  for (const key of existing === undefined ? [...stored.keys()] : CAP_FIELDS)
    if (stored.has(key)) range.reservation.set(key, stored.get(key) ?? null);
  input.filterAuthors(names, repo);
  // record-write verifies the journal once, after ranking and before the atomic append.
  return { reserved: true };
}

export function replay(
  input: Replay,
  spend: Row,
  run: string,
  caps: readonly PyObject[],
  repo: string,
  budget: CorrectionBudget,
  history: readonly Row[],
): string | { reserved: true } {
  const { ref } = input.call;
  const snapshots = caps.map((row) => reviewRow(row));
  if (snapshots.some((row) => Object.hasOwn(row, "role") && row.role !== "implementer"))
    return unsupported();
  const git = replayGit(input, spend, snapshots);
  const patchChanged = compareTrees(git, spend);
  const reservations = replayReservations(snapshots, spend, patchChanged);
  const { facts, slot } = reservations;
  const cycle = facts.active?.cycle;
  const matches = (row: Row) => sameRun(row.run_id, slot.worker_run);
  if (history.some((row) => truthy(row.cap_cycle) && (row.cap_cycle !== cycle || !matches(row))))
    return "restore the bound final verdict and its original reservation, then rerun land-check";
  const final = history.find(
    (row) => truthy(row.cap_decision) && !capRebaseReceipt(row) && matches(row),
  );
  const closed = history.some((row) => row.cap_decision === "close-and-redesign");
  if (final) return replayFinal(input, ref, repo, budget, facts, slot, final, closed);
  return replayOpen(input, git, spend, run, repo, patchChanged, reservations);
}
