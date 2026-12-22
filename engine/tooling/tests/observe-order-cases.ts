// The observation-order product of BatchObserver (#1494 review round 3, R3-1): rows O1-O216 of
// ~/.local/share/gate-architecture/607-reconcile/cases-a1b-order.md, printed by
// `node tooling/tests/observe-order-cases.ts` and run by src/singleflight/observe-order-matrix.test.ts.
//
// World: one observer, ref 1 with the cell's cache (`seed`). Read A (a land-check of refs 1 and 2)
// is sent first, read B (a land-check of ref 1 alone) second; each answers ref 1 present, absent
// (`r1: null`, the forge no longer has it) or fails. `order` says which answer arrives first
// (`sequential`: B is sent only after A answered); `gap` is the time between the two answers
// (0 is a tie, both in one millisecond). A probe then reads ref 1 by board with an expired deadline,
// which answers from what the observer knows without sending anything.
//
// Rules:
//   O1  Reads are ordered by when they are sent. An answer replaces what is known only if its read
//       was sent no earlier than the read that answered it; a seeded entry has no read and yields to
//       any answer. Arrival time never reorders reads, so a tie needs no other rule.
//   O2  Absence is an answer: it removes the known value, and an older read arriving later cannot
//       bring it back.
//   O3  A failed read is not an answer: what is known stays.
//   O4  An answer is recorded when it arrives, whatever happens to its caller afterwards.
//   O5  Each call answers ref 1 with what is known when it settles, by its age then: fresh under
//       30 s, stale under 330 s, otherwise missing (R6). A land-check whose read failed rejects.

const seeds = ["none", "fresh", "aged", "expired"] as const;
const answers = ["present", "absent", "fails"] as const;
const orders = ["a-first", "b-first", "sequential"] as const;
const gaps = [0, 10] as const;
export type Seed = (typeof seeds)[number];
export type Answer = (typeof answers)[number];
type Order = (typeof orders)[number];
export type OrderCell = {
  readonly seed: Seed;
  readonly a: Answer;
  readonly b: Answer;
  readonly order: Order;
  readonly gap: (typeof gaps)[number];
};
/** What a call answers for ref 1: `fresh(a)`, `stale(seed)`, `-` (missing) or `error`. */
export type OrderOutcome = { readonly a: string; readonly b: string; readonly probe: string };

export const seedAgeMs: Record<Seed, number | undefined> = {
  none: undefined,
  fresh: 20_000,
  aged: 40_000,
  expired: 400_000,
};

export function* orderCells(): Generator<OrderCell> {
  for (const seed of seeds)
    for (const a of answers)
      for (const b of answers)
        for (const order of orders) for (const gap of gaps) yield { seed, a, b, order, gap };
}

type Known = { readonly from: "seed" | "a" | "b"; readonly absent: boolean } | undefined;

export function expectedOrder(cell: OrderCell): OrderOutcome {
  const seedAge = seedAgeMs[cell.seed];
  let known: Known = seedAge === undefined ? undefined : { from: "seed", absent: false };
  const deliver = (atMs: number): string => {
    if (known === undefined || known.absent) return "-";
    if (known.from !== "seed") return `fresh(${known.from})`;
    const age = (seedAge ?? 0) + atMs;
    return age < 30_000 ? "fresh(seed)" : age < 330_000 ? "stale(seed)" : "-";
  };
  const arrive = (read: "a" | "b", answer: Answer, atMs: number): string => {
    if (answer === "fails") return "error"; // O3, and a land-check never answers past it
    if (read === "b" || known?.from !== "b") known = { from: read, absent: answer === "absent" }; // O1, O2
    return deliver(atMs); // O4, O5
  };
  const first = cell.order === "b-first" ? "b" : "a";
  const got = { a: "", b: "" };
  got[first] = arrive(first, cell[first], 0);
  const second = first === "a" ? "b" : "a";
  got[second] = arrive(second, cell[second], cell.gap);
  return { ...got, probe: deliver(cell.gap) };
}

if (import.meta.main) {
  const rows = [
    "| cell | ref 1 cache | A answers | B answers | order | gap ms | A gets | B gets | probe gets |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  let id = 0;
  for (const cell of orderCells()) {
    const got = expectedOrder(cell);
    rows.push(
      `| O${++id} | ${cell.seed} | ${cell.a} | ${cell.b} | ${cell.order} | ${cell.gap} | ${got.a} | ${got.b} | ${got.probe} |`,
    );
  }
  process.stdout.write(`${rows.join("\n")}\n`);
}
