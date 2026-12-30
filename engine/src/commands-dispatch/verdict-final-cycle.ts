// The hold of a corrected-candidate cycle (`post_cap_fix_review: once`) whose verdict is recorded.
import { compareTrees } from "../commands-routing/select-replay-git.ts";
import { recordedVerdict } from "../commands/landing/cap-cycle.ts";
import { replayReservations } from "../commands/landing/cap-reservations.ts";
import { capTargetOptions } from "../commands/landing/preflight.ts";
import * as rev from "../commands/review/entry.ts";
import { checkoutGit } from "../core/git-checkout.ts";
import { readRegularFile } from "../regular-file.ts";
import { deferNow, type DispatchEnv } from "./result.ts";
import { budgetHistory } from "./verdict-holds.ts";
import type { Slot, Stop } from "./verdict-range.ts";

export type Target = Parameters<typeof capTargetOptions>[1];
export type Source = { assets: Parameters<typeof capTargetOptions>[0]; assetsPath: string };
type PyObject = Parameters<typeof rev.reviewRow>[0];

const undecided = (): never => deferNow("the correction cycle needs Python");

/** `correction.coordinates` for a target that proves this very range; every other shape defers. */
function requireCoordinates(target: Target, slot: Slot, git: ReturnType<typeof checkoutGit>): void {
  const { tip } = target;
  if (
    tip === null ||
    !target.fresh ||
    target.moved ||
    target.kind === "head" ||
    target.error !== "" ||
    target.rangeError !== "" ||
    target.skillHold !== null ||
    slot.base === slot.head ||
    rev.uniqueMergeBase(git, tip, slot.head) !== slot.base
  )
    undecided();
}

/** The hold of a correction cycle whose active slot already has its verdict. The cycle is replayed
 * in full; a claim, a pending review or an inconsistent record is Python's. */
export function recordedCycle(
  target: Target,
  slot: Slot,
  history: { caps: PyObject[]; rounds: PyObject[]; repo: string; ref: string },
  { assets, assetsPath }: Source,
  env: DispatchEnv,
): Stop {
  const read: { options?: ReturnType<typeof rev.reviewOptions> } = {};
  capTargetOptions(assets, target, (policy) => {
    const text = readRegularFile(assetsPath, "utf8");
    read.options = rev.reviewOptions({ map: assets, text, harness: null }, policy);
    return {};
  });
  const options = read.options ?? undecided();
  const { max_rounds: max, round_counting } = options;
  const rounds = budgetHistory(history.rounds, { repo: history.repo, ref: history.ref });
  const counts = rev.numberedRounds(rounds, { round_counting });
  const spend = rounds.find((row, at) => (counts[at] ?? 0) >= max && !rev.truthy(row.cap_decision));
  if (
    !rev.correctionEnabled(options) ||
    spend === undefined ||
    rev.runKey(spend.run_id) === undefined ||
    !rev.truthy(spend.implementer)
  )
    return undecided();
  const git = checkoutGit({ cwd: env.repoRoot, env: env.env ?? {} });
  requireCoordinates(target, slot, git);
  const snapshots = history.caps.map((row) => rev.reviewRow(row));
  // On one common base the patches differ exactly when the trees do; a rebase needs a merge.
  for (const row of [spend, ...snapshots])
    if (
      row.base !== slot.base ||
      typeof row.head !== "string" ||
      !rev.isCommitSha(row.head) ||
      rev.uniqueMergeBase(git, slot.base, row.head) !== slot.base ||
      row.ref_shadow !== undefined
    )
      undecided();
  const replayed = replayReservations(snapshots, spend, compareTrees(git, spend));
  const final = recordedVerdict(rounds, replayed, options, "");
  const closed = rounds.some((row) => row.cap_decision === "close-and-redesign");
  if (final === undefined || (final.head !== slot.head && !closed)) return undecided();
  return { exitCode: 3, text: "rerun land-check for the recorded final verdict", locked: false };
}
