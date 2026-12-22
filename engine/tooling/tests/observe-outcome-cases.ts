// The full outcome product for BatchObserver.observe (#1490, slice A1b; review round 1 of #1494
// adds the clock, edge ages and a concurrent update): every cell of error kind × mode × signal ×
// waiter position × cache state × deadline × concurrent update, with its expected outcome for the
// two readers X (the subject) and Y. src/singleflight/observe-outcome-matrix.test.ts runs every
// cell; `node tooling/tests/observe-outcome-cases.ts` prints the table kept in
// ~/.local/share/gate-architecture/607-reconcile/cases-a1b-outcomes.md.
//
// World (fresh TTL 30 s, stale TTL 300 s, at most 2 refs per batch): X and Y observe refs 2 and 3
// of acme/widgets and ref 1 of acme/gadgets (`b1`) in the same mode, starting at T0. Ref 3 was read
// 29 950 ms before T0: fresh at T0, stale from T0 + 50 ms. Board answers ref 3 from cache;
// land-check reads refs 2 and 3 in one batch. Ref 2 has the cell's cache state; when it is read, X
// and Y share that one read, which the forge holds until the cell's event. b1 is never cached and its
// read is slow: the forge answers it only at T2. Timeline: when the forge is in a 429 backoff, the
// clock first moves 5001 ms (W); Z's update lands at T0 + W; the clock moves 100 ms to T1, where the
// deadline (`during`), the own abort and the event on ref 2's read happen; the clock moves 100 ms to
// T2, where b1 is answered; then the deadline `after`. So a reader that waits for every batch
// settles at T2, after ref 2's read already settled at T1 (review R1-1: decided at one time,
// delivered at a later one). Y always has its own signal and no deadline.

// Axes:
// - kind, the event on the shared read of ref 2:
//   - own-abort: X aborts its own signal, or Y its own when X has none; the read then answers 200.
//   - ok: the read answers 200.
//   - 429 / 5xx / non-json / network: the read fails that way.
//   (The deadline as an error kind is the deadline axis: `during` with kind `ok` is "the deadline
//   expires while the read is held", so the product has no impossible cell.)
// - deadline, when X's `deadline` aborts: none, before (already aborted when X starts), during (at
//   T1, while the read is held), after (once the read settled).
// - cache of ref 2: empty; fresh (read 1 s before T0); aged (40 s before T0); aged+429 (aged, with the
//   forge in a 429 backoff when X and Y start); aged-edge (329 850 ms before T0: within the stale
//   window at T1, past it at T2).
// - concurrent: none, or update (another call Z reads refs 2 and 5 at T0, on its own batch key, and
//   the forge answers it at once: a fresh observation of ref 2 while X's read is held, review R1-2).
//
// Rules:
// - R1: a caller's own abort rejects with its reason in every mode, unless its call already settled.
// - R2: land-check never answers partially. A forge failure rejects with that error, and a deadline
//   (before or during) rejects with the deadline's reason.
// - R3: when a read cannot finish for a board reader (a forge failure or its own deadline), it
//   answers what is known.
// - R4: board reads nothing for fresh cache, nor for aged cache during a 429 backoff.
// - R5: one reader leaving (abort or deadline) never ends the read for the other.
// - R6 (delivery, review R1-1/R1-2): each delivered ref is the newest observation of it known when
//   the call settles (its own read, a concurrent read, or the cache), newest meaning from the read
//   sent last (review R3-1, O1 of cases-a1b-order.md: Z is sent after the shared read of ref 2, so
//   Z's answer wins even when the shared read answers later), and its staleness is that
//   observation's age at that moment: fresh under 30 s, stale under 330 s, else missing (board).
//   Land-check delivers nothing older than its own read, never a ref it did not read. A ref is listed as
//   `<ref>:<fresh|stale>(<source>)`; `b1` is acme/gadgets#1.

const kinds = ["own-abort", "ok", "429", "5xx", "non-json", "network"] as const;
const modes = ["board", "land-check"] as const;
const signals = ["own", "none"] as const;
const positions = ["first", "last"] as const;
const caches = ["empty", "fresh", "aged", "aged+429", "aged-edge"] as const;
const deadlines = ["none", "before", "during", "after"] as const;
const concurrents = ["none", "update"] as const;

export type Kind = (typeof kinds)[number];
export type Cache = (typeof caches)[number];
export type Cell = {
  readonly kind: Kind;
  readonly mode: (typeof modes)[number];
  readonly signal: (typeof signals)[number];
  readonly position: (typeof positions)[number];
  readonly cache: Cache;
  readonly deadline: (typeof deadlines)[number];
  readonly concurrent: (typeof concurrents)[number];
};
/** `refs` lists the answered refs as `<n>:<fresh|stale>(<source>)`, the source being `seed` (the
 * cache before T0), `z` (the concurrent read) or `read` (the shared read); a ref not listed is
 * missing. */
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
              for (const concurrent of concurrents)
                yield { kind, mode, signal, position, cache, deadline, concurrent };
}

const freshTtlMs = 30_000;
const staleTtlMs = 300_000;
export const ref3AgeMs = 29_950;
export const advanceMs = 100;
export const backoffWaitMs = 5001;
/** How old ref 2's seed is at T0, or undefined when it has none. */
export const seedAgeMs = (cache: Cache): number | undefined =>
  cache === "empty"
    ? undefined
    : cache === "fresh"
      ? 1000
      : cache === "aged-edge"
        ? 329_850
        : 40_000;

/** `at` is when the observation was made; it ranks by when its read was sent: seed, read, z. */
type Seen = { readonly at: number; readonly source: "seed" | "z" | "read" };
const sendRank = { seed: 0, read: 1, z: 2 } as const;
const label = (ref: string, seen: Seen | undefined, now: number): string | undefined => {
  if (seen === undefined) return undefined;
  const age = now - seen.at;
  if (age >= freshTtlMs + staleTtlMs) return undefined;
  return `${ref}:${age < freshTtlMs ? "fresh" : "stale"}(${seen.source})`;
};
const newest = (...seen: (Seen | undefined)[]): Seen | undefined =>
  seen.reduce<Seen | undefined>(
    (a, b) =>
      b !== undefined && (a === undefined || sendRank[b.source] > sendRank[a.source]) ? b : a,
    undefined,
  );
type Refs = { readonly r2: Seen | undefined; readonly r3: Seen | undefined; readonly b1?: Seen };
const deliver = (now: number, { r2, r3, b1 }: Refs): Outcome => ({
  status: "ok",
  refs: [label("b1", b1, now), label("2", r2, now), label("3", r3, now)] // the result's order
    .filter((r) => r !== undefined)
    .join(" "),
});

const forgeFailure = (kind: Kind) => kind !== "own-abort" && kind !== "ok";

type Timeline = {
  readonly xAborts: boolean;
  readonly yAborts: boolean;
  readonly xLeft: boolean;
  readonly fails: boolean;
  readonly w: number; // T0 = 0
  readonly t1: number;
  readonly t2: number;
};
const timeline = (cell: Cell): Timeline => {
  const w = cell.cache === "aged+429" ? backoffWaitMs : 0;
  return {
    xAborts: cell.kind === "own-abort" && cell.signal === "own",
    yAborts: cell.kind === "own-abort" && cell.signal === "none",
    xLeft: cell.deadline === "before" || cell.deadline === "during",
    fails: forgeFailure(cell.kind),
    w,
    t1: w + advanceMs,
    t2: w + 2 * advanceMs,
  };
};
const read = (at: number): Seen => ({ at, source: "read" });

function landCheck(cell: Cell, { xAborts, yAborts, xLeft, fails, w, t1, t2 }: Timeline) {
  const z: Seen | undefined = cell.concurrent === "update" ? { at: w, source: "z" } : undefined;
  const full = deliver(t2, { r2: newest(read(t1), z), r3: read(t1), b1: read(t2) });
  const failure: Outcome | undefined = fails ? { status: "error", reason: cell.kind } : undefined;
  const x: Outcome = xLeft
    ? { status: "error", reason: "deadline" }
    : xAborts
      ? { status: "error", reason: "own" }
      : (failure ?? full);
  const y: Outcome = yAborts ? { status: "error", reason: "own" } : (failure ?? full);
  return { x, y };
}

function board(cell: Cell, { xAborts, yAborts, xLeft, fails, w, t1, t2 }: Timeline) {
  const seedAge = seedAgeMs(cell.cache);
  const seed2: Seen | undefined =
    seedAge === undefined ? undefined : { at: -seedAge, source: "seed" };
  const z: Seen | undefined = cell.concurrent === "update" ? { at: w, source: "z" } : undefined;
  // Board reads ref 2 unless it is fresh, or aged during a 429 backoff (then it answers the seed).
  const reads = cell.cache === "empty" || cell.cache === "aged" || cell.cache === "aged-edge";
  // The read answers unless it fails, or every reader left it (X by deadline, Y by its abort).
  const answered = reads && !fails && !(yAborts && xLeft);
  // What a board reader settling at `now` knows: Z's update lands right after T0 + W.
  const known = (now: number, withRead: boolean): Outcome =>
    deliver(now, {
      r2: newest(seed2, now > w ? z : undefined, withRead ? read(t1) : undefined),
      r3: { at: -ref3AgeMs, source: "seed" },
      ...(now === t2 ? { b1: read(t2) } : {}),
    });
  const x: Outcome =
    cell.deadline === "before"
      ? known(0, false)
      : cell.deadline === "during"
        ? known(t1, false)
        : xAborts
          ? { status: "error", reason: "own" }
          : known(t2, answered);
  const y: Outcome = yAborts ? { status: "error", reason: "own" } : known(t2, answered);
  return { x, y };
}

export function expected(cell: Cell): { readonly x: Outcome; readonly y: Outcome } {
  return cell.mode === "land-check" ? landCheck(cell, timeline(cell)) : board(cell, timeline(cell));
}

const show = (outcome: Outcome) =>
  outcome.status === "ok" ? outcome.refs || "(none)" : `rejects (${outcome.reason})`;

if (import.meta.main) {
  const rows = [
    "| cell | kind | mode | X signal | X joins | ref 2 cache | X deadline | concurrent | X gets | Y gets |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  let id = 0;
  for (const cell of allCells()) {
    const { x, y } = expected(cell);
    rows.push(
      `| D${++id} | ${cell.kind} | ${cell.mode} | ${cell.signal} | ${cell.position} | ${cell.cache} | ${cell.deadline} | ${cell.concurrent} | ${show(x)} | ${show(y)} |`,
    );
  }
  process.stdout.write(`${rows.join("\n")}\n`);
}
