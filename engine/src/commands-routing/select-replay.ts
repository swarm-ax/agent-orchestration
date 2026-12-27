import { randomUUID } from "node:crypto";

import { PULL } from "../commands-dispatch/verdict-subject.ts";
import { replayReservations, reserve } from "../commands/landing/cap-reservations.ts";
import { transitionCap } from "../commands/landing/cap-state.ts";
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import type { Row } from "../commands/review/projection.ts";
import { reviewRow } from "../commands/review/row-types.ts";
import { unsupported, type Replay } from "./select-correction-policy.ts";
import { compareTrees, replayGit, requireSingleAuthor } from "./select-replay-git.ts";

export function replay(
  input: Replay,
  spend: Row,
  run: string,
  caps: readonly PyObject[],
  repo: string,
): { reserved: true } {
  const { range, call } = input;
  const { base, head } = range;
  const { ref } = call;
  const snapshots = caps.map((row) => reviewRow(row));
  if (snapshots.some((row) => Object.hasOwn(row, "role") && row.role !== "implementer"))
    return unsupported();
  const git = replayGit(input, spend, snapshots);
  const patchChanged = compareTrees(git, spend);
  const { facts, slots } = replayReservations(snapshots, spend, patchChanged);
  if ((call.runId ?? "") === "" || !PULL.test(ref)) return unsupported();
  requireSingleAuthor(input, git, spend);
  const cycle = facts.active?.cycle ?? randomUUID().replaceAll("-", "");
  if (slots.has(JSON.stringify([base, head])) || facts.fixOrigin) return unsupported();
  const next = reserve(patchChanged, spend, null, { base, head }, cycle);
  const proposed = transitionCap(facts, { tag: "intent", event: "RESERVE_NEW", evidence: next });
  if (proposed.tag !== "facts") return unsupported();
  range.reservation = new Map<string, PyJson>([
    ["event", "review-cap"],
    ["repo", repo],
    ["ref", ref],
    ["decision", "final-review"],
    ["cycle", cycle],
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
