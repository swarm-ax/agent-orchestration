// The reader product for shared forge reads (#1490, A1a round 1): every interleaving of join,
// abort and complete for up to 3 readers of one key, on the two public read paths
// (ForgeClient.graphql and BatchObserver.observe), with the expected outcome of every reader and
// every HTTP request. src/singleflight/shared-read-matrix.test.ts runs every cell; `node
// tooling/shared-read-cases.ts` prints the table kept in
// ~/.local/share/gate-architecture/607-reconcile/cases-a1a-readers.md.
//
// Events: `J<i>` reader i joins (reader index = join order), `A<i>` reader i aborts its own signal,
// `C` the forge answers the request in flight. Each reader joins once, aborts at most once and only
// after joining; `C` happens once, after the first join. At the end every request still in flight
// is answered. A reader that never aborts has no signal.
//
// Axes:
// - level: graphql (one ForgeClient) or observe (BatchObservers on one client and one Singleflight).
// - ttl: where a completed read is cached. graphql: client Singleflight fresh TTL 0 or 60 s.
//   observe: `sf` (shared Singleflight fresh TTL 60 s, observer freshTtlMs 0: the TTL mismatch of
//   review R1), `observer` (Singleflight TTL 0, observer freshTtlMs 30 s), or `none`.
// - observers (observe only): 1, or 2 sharing the client and the Singleflight; reader i uses
//   observer i mod 2.
// - modes (observe only): board or land-check per reader. Land-check never takes a cached answer.
// - turns: `each` (every event in its own turn: the test waits for the engine to settle after
//   each) or `joint` (turn boundaries only right before and after `C`, so the joins and aborts
//   around it run in one synchronous turn, as in review R1). A read created and left within one
//   turn is never sent; requests are numbered in the order they are sent.
//
// Rules:
// - S1: a cached answer is not a reader. A board reader joining after a completed read takes the
//   cache (the shared Singleflight cache, or its own observer's item cache) and never holds,
//   joins or ends a request. Its call still honours its own signal until it settles: an abort in
//   the same turn rejects with the reason (R1-3).
// - S2: readers belong to the in-flight read, shared by every consumer of that key: both
//   observers, both modes.
// - S3: a reader that aborts while in the read rejects at once with its signal's reason, verbatim.
// - S4: the request is aborted exactly when its last reader leaves before it is answered, and its
//   key is free in that same tick: the next live reader starts a new request.
// - S5: an answered request settles every reader still in it with its value; an aborted reader keeps
//   its rejection, and a late abort changes nothing.
// - S6: no abort listener and no reader entry stays behind once a reader settled or left: at every
//   turn boundary the read's reader count is the number of readers still in it.

type Level = "graphql" | "observe";
type Ttl = "0" | "60s" | "sf" | "observer" | "none";
type Mode = "board" | "land-check";
type Turns = "each" | "joint";
export type Cell = {
  readonly level: Level;
  readonly turns: Turns;
  readonly ttl: Ttl;
  readonly observers: 1 | 2;
  readonly modes: readonly Mode[];
  readonly events: readonly string[];
};
/** Per reader: `v<k>` (the answer of request k) or `own` (its own abort reason). */
export type Expected = {
  readonly readers: readonly string[];
  readonly requests: number;
  readonly aborted: readonly number[];
  /** At each turn boundary (the index of the event it follows): readers in the read in flight, or
   * undefined when no read is in flight for the key. */
  readonly inflight: ReadonlyMap<number, number | undefined>;
};

function sequences(n: number): string[][] {
  const out: string[][] = [];
  const walk = (seq: string[], joined: number, left: ReadonlySet<number>, answered: boolean) => {
    if (joined === n && answered) out.push(seq);
    if (joined < n) walk([...seq, `J${joined}`], joined + 1, left, answered);
    if (joined > 0 && !answered) walk([...seq, "C"], joined, left, true);
    for (let i = 0; i < joined; i++)
      if (!left.has(i)) walk([...seq, `A${i}`], joined, new Set([...left, i]), answered);
  };
  walk([], 0, new Set(), false);
  return out;
}

const modeSets = (n: number): Mode[][] =>
  n === 0
    ? [[]]
    : modeSets(n - 1).flatMap((rest) => [
        ["land-check", ...rest] as Mode[],
        ["board", ...rest] as Mode[],
      ]);

export function* allCells(): Generator<Cell> {
  for (const turns of ["each", "joint"] as const)
    for (const n of [1, 2, 3])
      for (const events of sequences(n)) {
        const lc = Array.from({ length: n }, (): Mode => "land-check");
        for (const ttl of ["0", "60s"] as const)
          yield { level: "graphql", turns, ttl, observers: 1, modes: lc, events };
        for (const modes of modeSets(n))
          for (const observers of [1, 2] as const)
            for (const ttl of n === 3 ? (["sf"] as const) : (["sf", "observer", "none"] as const))
              yield { level: "observe", turns, ttl, observers, modes, events };
      }
}

/** Whether a turn boundary follows event `step`. */
export const boundaryAfter = (cell: Cell, step: number): boolean =>
  cell.turns === "each" ||
  step === cell.events.length - 1 ||
  cell.events[step] === "C" ||
  cell.events[step + 1] === "C";

export const readerCount = (cell: Cell): number =>
  cell.events.filter((e) => e.startsWith("J")).length;

export function expected(cell: Cell): Expected {
  const n = readerCount(cell);
  const readers = Array.from({ length: n }, () => "pending");
  const aborted: number[] = [];
  const inflight = new Map<number, number | undefined>();
  let sent = 0;
  let live: { k: number | undefined; readers: Set<number> } | undefined;
  let shared: number | undefined; // the cached answer in the Singleflight
  const own: (number | undefined)[] = [undefined, undefined]; // each observer's item cache
  const settling = new Map<number, number>(); // cache hits not yet delivered (until the turn ends)
  const observer = (i: number) => (cell.observers === 2 ? i % 2 : 0);
  const cached = (i: number): number | undefined => {
    if (cell.level === "graphql") return cell.ttl === "60s" ? shared : undefined;
    if (cell.modes[i] !== "board") return undefined;
    if (cell.ttl === "sf") return shared;
    return cell.ttl === "observer" ? own[observer(i)] : undefined;
  };
  const answer = () => {
    if (live?.k === undefined) return;
    for (const i of live.readers) {
      readers[i] = `v${live.k}`;
      own[observer(i)] = live.k;
    }
    shared = live.k;
    live = undefined;
  };
  for (const [step, event] of cell.events.entries()) {
    const i = Number(event.slice(1));
    if (event === "C") answer();
    else if (event.startsWith("J")) {
      const hit = cached(i);
      if (hit !== undefined) settling.set(i, hit);
      else if (live !== undefined) live.readers.add(i);
      else live = { k: undefined, readers: new Set([i]) };
    } else if (settling.delete(i)) readers[i] = "own";
    else if (live?.readers.delete(i) === true) {
      readers[i] = "own";
      if (live.readers.size === 0) {
        if (live.k !== undefined) aborted.push(live.k);
        live = undefined;
      }
    }
    if (!boundaryAfter(cell, step)) continue;
    for (const [reader, hit] of settling) {
      readers[reader] = `v${hit}`;
      own[observer(reader)] = hit;
    }
    settling.clear();
    if (live !== undefined) live.k ??= sent++;
    inflight.set(step, live?.readers.size);
  }
  answer();
  return { readers, requests: sent, aborted, inflight };
}

if (import.meta.main) {
  const rows = [
    "| cell | level | turns | ttl | observers | modes | events | readers get | requests | aborted |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  let id = 0;
  for (const cell of allCells()) {
    const want = expected(cell);
    rows.push(
      `| S${++id} | ${cell.level} | ${cell.turns} | ${cell.ttl} | ${cell.observers} | ${cell.modes.join(",")} | ${cell.events.join(" ")} | ${want.readers.join(" ")} | ${want.requests} | ${want.aborted.join(",") || "-"} |`,
    );
  }
  process.stdout.write(`${rows.join("\n")}\n`);
}

// The reason product (R1-4): a caller's own abort rejects with its signal's reason, verbatim
// (identity), whatever its type, on every read path and at every abort timing.
const kinds = ["error", "string", "undefined", "object", "dom-exception"] as const;
export const reasonKinds = [...kinds, "null", "zero", "empty-string", "false"] as const; // R2-3
const reasonPaths = ["graphql", "observe board", "observe land-check"] as const;
const reasonTimings = ["before call", "same turn", "while held"] as const;
export type ReasonCell = {
  readonly reason: (typeof reasonKinds)[number];
  readonly path: (typeof reasonPaths)[number];
  readonly timing: (typeof reasonTimings)[number];
};
export function* reasonCells(): Generator<ReasonCell> {
  for (const reason of reasonKinds)
    for (const path of reasonPaths)
      for (const timing of reasonTimings) yield { reason, path, timing };
}
