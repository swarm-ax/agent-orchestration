// The abort-timing product for BatchObserver.observe (#1494 review round 1, R1-3 and R1-4): every
// cell of mode × abort source × path × abort reason type × abort timing, with its expected outcome.
// src/singleflight/observe-abort-matrix.test.ts runs every cell; `node
// tooling/tests/observe-abort-cases.ts` prints the table kept in
// ~/.local/share/gate-architecture/607-reconcile/cases-a1b-aborts.md.
//
// World: one call observes ref 1 of acme/widgets.
//
// Axes:
// - mode: board, land-check.
// - source, what aborts: own (the call's `signal`) or deadline (its `deadline`).
// - path: cache (board finds ref 1 fresh in its cache, land-check observes no ref: the call reads
//   nothing) or read (the forge answers the read of ref 1 at once).
// - reason, what the source aborts with: an Error, a string, nothing (the platform's AbortError
//   DOMException), a plain object, a TimeoutError DOMException, or a falsy value: null, 0, "" or
//   false (A1a review round 2, R2-3).
// - timing: before (the source is aborted before the call), step k (after k microtask turns, k = 0
//   is synchronously after the call returns, up to two turns past the turn the call settles in
//   when nothing aborts it), settled (after the call settled).
//
// Rules:
// - A1: a call whose source aborts while it is pending (before, or a step at which the promise is
//   still pending) rejects with that source's reason itself (the same value), on every path and in
//   every mode, except a board deadline.
// - A2: a board deadline never rejects: the call answers what it knows (outcome rule R3).
// - A3: a source that aborts once the call settled changes nothing: the call keeps its answer.

const modes = ["board", "land-check"] as const;
const sources = ["own", "deadline"] as const;
const paths = ["cache", "read"] as const;
const kinds = ["Error", "string", "none", "object", "TimeoutError"] as const;
const reasonKinds = [...kinds, "null", "zero", "empty-string", "false"] as const;
export type ReasonKind = (typeof reasonKinds)[number];
export type Cell = {
  readonly mode: (typeof modes)[number];
  readonly source: (typeof sources)[number];
  readonly path: (typeof paths)[number];
  readonly reason: ReasonKind;
};
export type Outcome = "rejects with the reason" | "answers";

export function* allCells(): Generator<Cell> {
  for (const mode of modes)
    for (const source of sources)
      for (const path of paths)
        for (const reason of reasonKinds) yield { mode, source, path, reason };
}

export const makeReason = (kind: ReasonKind): unknown =>
  ({
    Error: new Error("left"),
    string: "left",
    none: undefined,
    object: { left: true },
    TimeoutError: new DOMException("late", "TimeoutError"),
    null: null,
    zero: 0,
    "empty-string": "",
    false: false,
  })[kind];

export function expected(cell: Cell, pending: boolean): Outcome {
  if (cell.mode === "board" && cell.source === "deadline") return "answers"; // A2
  return pending ? "rejects with the reason" : "answers"; // A1, A3
}

if (import.meta.main) {
  const rows = [
    "| cell | mode | source | path | reason | aborted while pending | aborted once settled |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  let id = 0;
  for (const cell of allCells())
    rows.push(
      `| A${++id} | ${cell.mode} | ${cell.source} | ${cell.path} | ${cell.reason} | ${expected(cell, true)} | ${expected(cell, false)} |`,
    );
  process.stdout.write(`${rows.join("\n")}\n`);
}
