// The full outcome product for BatchObserver.observe (#1490, slice A1b): every cell of
// error kind × mode × signal × waiter position × cache state × deadline, with its expected
// outcome for the two readers X (the subject) and Y. The test
// (src/singleflight/observe-outcome-matrix.test.ts) runs every cell; `node
// tooling/observe-outcome-cases.ts` prints the table kept in
// ~/.local/share/gate-architecture/607-reconcile/cases-a1b-outcomes.md.
//
// World: X and Y observe refs 2 and 3 of one repo in the same mode, one ref per batch. Ref 3 is
// fresh in the observer cache (board answers it from there; land-check reads it live and the forge
// answers at once). Ref 2 has the cell's cache state; when it is read, X and Y share that one read,
// which the forge holds until the cell's event. Y always has its own signal and no deadline.
//
// Axes:
// - kind, the event on the shared read of ref 2:
//   - own-abort: X aborts its own signal, or Y its own when X has none; the read then answers 200.
//   - ok: the read answers 200.
//   - 429 / 5xx / non-json / network: the read fails that way.
//   (The deadline as an error kind is the deadline axis: `during` with kind `ok` is "the deadline
//   expires while the read is held", so the product has no impossible cell.)
// - deadline, when X's `deadline` aborts: none, before (already aborted when X starts), during
//   (while the read is held), after (once the read settled).
// - cache of ref 2: empty; fresh (younger than the fresh TTL); aged (past the fresh TTL, within the
//   stale TTL); aged+429 (aged, with the forge in a 429 backoff when X and Y start).
//
// Rules:
// - R1: a caller's own abort rejects with its reason in every mode, unless its call already settled.
// - R2: land-check never answers partially: a forge failure rejects with that error, and a deadline
//   (before or during) rejects with the deadline's reason. Land-check ignores the cache.
// - R3: board answers what it has when a read cannot finish for it (a forge failure or its own
//   deadline): fresh cache, then aged cache marked stale, else the ref is missing. R4-1 is the
//   aged-cache case at a deadline.
// - R4: board reads nothing for fresh cache, nor for aged cache during a 429 backoff (served stale).
// - R5: one reader leaving (abort or deadline) never ends the read for the other.

const kinds = ["own-abort", "ok", "429", "5xx", "non-json", "network"] as const;
const modes = ["board", "land-check"] as const;
const signals = ["own", "none"] as const;
const positions = ["first", "last"] as const;
const caches = ["empty", "fresh", "aged", "aged+429"] as const;
const deadlines = ["none", "before", "during", "after"] as const;

export type Kind = (typeof kinds)[number];
export type Cell = {
  readonly kind: Kind;
  readonly mode: (typeof modes)[number];
  readonly signal: (typeof signals)[number];
  readonly position: (typeof positions)[number];
  readonly cache: (typeof caches)[number];
  readonly deadline: (typeof deadlines)[number];
};
/** `refs` lists the answered refs as `<n>:fresh` or `<n>:stale`; a ref not listed is missing. */
export type Outcome =
  | { readonly status: "ok"; readonly refs: string }
  | { readonly status: "error"; readonly reason: "own" | "deadline" | Kind };

export function* allCells(): Generator<Cell> {
  for (const kind of kinds)
    for (const mode of modes)
      for (const signal of signals)
        for (const position of positions)
          for (const cache of caches)
            for (const deadline of deadlines)
              yield { kind, mode, signal, position, cache, deadline };
}

const forgeFailure = (kind: Kind) => kind !== "own-abort" && kind !== "ok";
const ok = (ref2: "fresh" | "stale" | "missing"): Outcome => ({
  status: "ok",
  refs: ref2 === "missing" ? "3:fresh" : `2:${ref2} 3:fresh`,
});

/** What a board reader gets for ref 2 without its read: fresh cache, aged cache as stale, or nothing. */
const cacheOnly = (cell: Cell): Outcome =>
  ok(cell.cache === "fresh" ? "fresh" : cell.cache === "empty" ? "missing" : "stale");

export function expected(cell: Cell): { readonly x: Outcome; readonly y: Outcome } {
  const xAborts = cell.kind === "own-abort" && cell.signal === "own";
  const yAborts = cell.kind === "own-abort" && cell.signal === "none";
  const xLeft = cell.deadline === "before" || cell.deadline === "during";
  const fails = forgeFailure(cell.kind);
  if (cell.mode === "land-check") {
    const full = ok("fresh");
    const x: Outcome = xLeft
      ? { status: "error", reason: "deadline" }
      : xAborts
        ? { status: "error", reason: "own" }
        : fails
          ? { status: "error", reason: cell.kind }
          : full;
    const y: Outcome = yAborts
      ? { status: "error", reason: "own" }
      : fails
        ? { status: "error", reason: cell.kind }
        : full;
    return { x, y };
  }
  const read = cell.cache === "empty" || cell.cache === "aged";
  const x: Outcome =
    !read || xLeft || fails
      ? cacheOnly(cell)
      : xAborts
        ? { status: "error", reason: "own" }
        : ok("fresh");
  const y: Outcome =
    !read || fails ? cacheOnly(cell) : yAborts ? { status: "error", reason: "own" } : ok("fresh");
  return { x, y };
}

const show = (outcome: Outcome) =>
  outcome.status === "ok" ? outcome.refs : `rejects (${outcome.reason})`;

if (import.meta.main) {
  const rows = [
    "| cell | kind | mode | X signal | X joins | ref 2 cache | X deadline | X gets | Y gets |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  let id = 0;
  for (const cell of allCells()) {
    const { x, y } = expected(cell);
    rows.push(
      `| D${++id} | ${cell.kind} | ${cell.mode} | ${cell.signal} | ${cell.position} | ${cell.cache} | ${cell.deadline} | ${show(x)} | ${show(y)} |`,
    );
  }
  process.stdout.write(`${rows.join("\n")}\n`);
}
