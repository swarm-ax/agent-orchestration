import { randomUUID } from "node:crypto";

import { PULL } from "../commands-dispatch/verdict-subject.ts";
import {
  checked,
  type PatchChanged,
  replayReservations,
  reserve,
  same,
} from "../commands/landing/cap-reservations.ts";
import { activeCapBinding, type CapFacts, transitionCap } from "../commands/landing/cap-state.ts";
import { orchCommand } from "../commands/landing/command.ts";
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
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
import { resolveImplementer } from "../reviewer-selection/entry.ts";
import {
  type CorrectionBudget,
  deferNow,
  unsupported,
  type Replay,
} from "./select-correction-policy.ts";
import { compareTrees, replayGit, requireSingleAuthor } from "./select-replay-git.ts";

const FILES = ["assets", "catalog", "ledger"];
const actionArgs = ({ call }: Replay, ref: string) => ({
  ref,
  current_harness: call.context.actionHarness,
  assets: call.context.actionAssets,
  risk: call.risk,
});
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
  requireSingleAuthor(input, git, spend);
  const resolved = resolveImplementer(input.host.catalog, input.call.implementer)?.get("id");
  const implementer = typeof resolved === "string" ? resolved : input.call.implementer;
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

export function replay(
  input: Replay,
  spend: Row,
  run: string,
  caps: readonly PyObject[],
  repo: string,
  budget: CorrectionBudget,
  history: readonly Row[],
): string | { reserved: true } {
  const { range, call } = input;
  const { base, head } = range;
  const { ref } = call;
  const snapshots = caps.map((row) => reviewRow(row));
  if (snapshots.some((row) => Object.hasOwn(row, "role") && row.role !== "implementer"))
    return unsupported();
  const git = replayGit(input, spend, snapshots);
  const patchChanged = compareTrees(git, spend);
  const { facts, slots, slot } = replayReservations(snapshots, spend, patchChanged);
  const cycle = facts.active?.cycle;
  const matches = (row: Row) => sameRun(row.run_id, slot.worker_run);
  if (history.some((row) => truthy(row.cap_cycle) && (row.cap_cycle !== cycle || !matches(row))))
    return "restore the bound final verdict and its original reservation, then rerun land-check";
  const final = history.find(
    (row) => truthy(row.cap_decision) && !capRebaseReceipt(row) && matches(row),
  );
  const closed = history.some((row) => row.cap_decision === "close-and-redesign");
  if (final) return replayFinal(input, ref, repo, budget, facts, slot, final, closed);
  const returned = !matchesRange(slot, base, head)
    ? slots.get(JSON.stringify([base, head]))
    : undefined;
  if (truthy(slot.worker_run) || truthy(returned?.worker_run))
    return replayPending(input, git, ref, repo, spend, patchChanged, facts, slots, slot);
  if ((call.runId ?? "") === "" || !PULL.test(ref)) return unsupported();
  requireSingleAuthor(input, git, spend);
  const nextCycle = cycle ?? randomUUID().replaceAll("-", "");
  if (slots.has(JSON.stringify([base, head])) || facts.fixOrigin) return unsupported();
  const next = reserve(patchChanged, spend, null, { base, head }, nextCycle);
  const proposed = transitionCap(facts, { tag: "intent", event: "RESERVE_NEW", evidence: next });
  if (proposed.tag !== "facts") return unsupported();
  range.reservation = new Map<string, PyJson>([
    ["event", "review-cap"],
    ["repo", repo],
    ["ref", ref],
    ["decision", "final-review"],
    ["cycle", nextCycle],
    ["cap_v1", 1],
    ["spend_run", run],
    ["candidate", next.candidate],
    ["fix_origin", proposed.fixOrigin ? [base, head] : null],
    ["base", base],
    ["head", head],
  ]);
  // record-write verifies the journal once, after ranking and before the atomic append.
  return { reserved: true };
}
