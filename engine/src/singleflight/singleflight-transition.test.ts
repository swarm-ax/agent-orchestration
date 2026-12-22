// The transition model of one Singleflight read (A1a review round 2: R2-1, R2-2). The table and the
// red/green counts are in ~/.local/share/gate-architecture/607-reconcile/cases-a1a-transitions.md.
//
// A read ends by exactly one transition: either its last reader leaves (the read is abandoned) or
// its load settles (the read is answered). Each transition changes state first and only then runs
// side effects, in a fixed order:
// - answered: forget the key, publish the value to the TTL cache, settle every reader still in it;
// - abandoned: forget the key, reject the reader that left, dispatch abort to the load.
// No listener can observe a state between the two, so a `run` from any listener either joins the
// read still in flight or starts a new one, and a value is published only by a read that no reader
// abandoned.
//
// Axes (all cells): load outcome (resolve or reject after 0-7 microtasks, synchronous throw, held
// forever, or cooperative: rejects when its flight aborts) x reader 0 and reader 1 abort offset
// (never or 0-7 microtasks after both joined) x fresh TTL (0 or 50 s) x re-entrant probe (none; a
// `run` from the load's abort listener; a `run` from reader 0's signal listener added before or
// after it joined).
//
// Rules, checked in every cell:
// - T1: the load's signal aborts at most once, and only if every reader left with its own reason.
// - T2: a reader never aborted, or aborted after a reader that got the load's outcome, gets that
//   outcome; every reader that got its own reason aborted before any reader that got the outcome.
// - T3: the value is published (a later `run` answers it from the TTL cache) iff the load resolved,
//   its signal never aborted and the TTL is positive.
// - T4: once the read ended no key, reader entry or listener stays behind; a held read keeps
//   exactly the readers still in it.
// - T5: a re-entrant `run` settles (unless it joined a held read nobody abandoned), never joins a
//   read that ends abandoned, and starts a new read when it runs from the load's abort listener.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { Singleflight, type Flight } from "./singleflight.ts";

type LoadKind = `resolve@${number}` | `reject@${number}` | "throw" | "held" | "cooperative";
type Probe = "none" | "load-abort" | "caller-before" | "caller-after";
type Cell = { load: LoadKind; ttl: number; probe: Probe; aborts: readonly [number, number] };
type Outcome = { state: "pending" | "ok" | "err"; value: unknown };

const NEVER = -1;
const offsets = [NEVER, 0, 1, 2, 3, 4, 5, 6, 7];
const loads: LoadKind[] = [
  ...[0, 1, 2, 3, 4, 5, 6, 7].flatMap((c): LoadKind[] => [`resolve@${c}`, `reject@${c}`]),
  "throw",
  "held",
  "cooperative",
];
const probes: Probe[] = ["none", "load-abort", "caller-before", "caller-after"];
const key = "k";
const loadError = new Error("load failed");

const track = (promise: Promise<unknown>): Outcome => {
  const out: Outcome = { state: "pending", value: undefined };
  promise.then(
    (value) => Object.assign(out, { state: "ok", value }),
    (value: unknown) => Object.assign(out, { state: "err", value }),
  );
  return out;
};

const hops = (n: number): Promise<void> => {
  let p = Promise.resolve();
  for (let i = 0; i < n; i++) p = p.then(() => undefined);
  return p;
};

function body(kind: LoadKind, flight: Flight): string | Promise<string> {
  if (kind === "throw") throw loadError;
  if (kind === "held") return new Promise<string>(() => undefined);
  if (kind === "cooperative")
    return new Promise<string>((_resolve, reject) =>
      flight.signal.addEventListener("abort", () => reject(flight.signal.reason as Error)),
    );
  const [how, at] = kind.split("@");
  return hops(Number(at)).then(() => {
    if (how === "reject") throw loadError;
    return "v";
  });
}

/** Runs one schedule; returns what the rules need to see. */
async function play(cell: Cell) {
  const sf = new Singleflight<string>({ freshTtlMs: cell.ttl });
  const reasons = [{ reader: 0 }, { reader: 1 }];
  const controllers = [new AbortController(), new AbortController()];
  let flightSignal: AbortSignal | undefined;
  let retryLoads = 0;
  let retry: Outcome | undefined;
  let retryJoined: "old" | "new" | undefined;
  const retryRun = () => {
    retryJoined = sf.inflight(key) === undefined ? "new" : "old";
    retry = track(sf.run(key, () => (retryLoads++, "r")));
  };
  const load = (flight: Flight) => {
    flightSignal = flight.signal;
    flight.signal.addEventListener("abort", () => {
      if (cell.probe === "load-abort") retryRun();
    });
    return body(cell.load, flight);
  };
  const probeSignal = (controllers[0] as AbortController).signal;
  if (cell.probe === "caller-before")
    probeSignal.addEventListener("abort", retryRun, { once: true });
  const outcomes = controllers.map((c) => track(sf.run(key, load, { signal: c.signal })));
  if (cell.probe === "caller-after")
    probeSignal.addEventListener("abort", retryRun, { once: true });
  for (let step = 0; step < 8; step++) {
    for (const [i, at] of cell.aborts.entries()) if (at === step) controllers[i]?.abort(reasons[i]);
    await Promise.resolve();
  }
  for (let i = 0; i < 32; i++) await Promise.resolve();
  await setImmediate();
  const ended = sf.inflight(key) === undefined;
  const readers = sf.readers(key);
  const listeners = controllers.map((c) => getEventListeners(c.signal, "abort").length);
  let published: boolean | undefined;
  if (ended) {
    const probe = track(sf.run(key, () => "p"));
    await setImmediate();
    published = probe.value === "v";
  }
  return {
    reasons,
    outcomes,
    loadAborts: flightSignal?.aborted === true ? 1 : 0,
    retry,
    retryJoined,
    retryLoads,
    ended,
    readers,
    listeners,
    published,
  };
}

type Played = Awaited<ReturnType<typeof play>>;
const held = (cell: Cell) => cell.load === "held" || cell.load === "cooperative";
const own = (got: Played, i: number) =>
  got.outcomes[i]?.state === "err" && got.outcomes[i].value === got.reasons[i];
const order = (cell: Cell, i: number) =>
  cell.aborts[i] === NEVER ? Infinity : (cell.aborts[i] as number) * 2 + i;

function rules(cell: Cell, got: Played): string[] {
  const broken: string[] = [];
  const left = [0, 1].map((i) => own(got, i));
  const anchored = got.retryJoined === "old"; // a re-entrant run with no signal holds the read too
  if (got.loadAborts > 1 || (got.loadAborts === 1 && !left.every(Boolean))) broken.push("T1");
  if (left.every(Boolean) && !anchored && got.loadAborts !== 1) broken.push("T1 not aborted");
  const answer = cell.load.startsWith("resolve") ? "v" : loadError;
  const answered = [0, 1].filter((i) => got.outcomes[i]?.state !== "pending" && left[i] !== true);
  const firstAnswer = Math.min(...answered.map((i) => order(cell, i)));
  for (const i of [0, 1]) {
    const outcome = got.outcomes[i] as Outcome;
    if (left[i] === true && order(cell, i) > firstAnswer)
      broken.push(`T2 reader ${i} left after the answer`);
    if (answered.includes(i) && outcome.value !== answer)
      broken.push(`T2 reader ${i} got ${String(outcome.value)}`);
    if (outcome.state === "pending" && !(held(cell) && got.loadAborts === 0))
      broken.push(`T2 reader ${i} pending`);
  }
  const wantPublished = cell.load.startsWith("resolve") && got.loadAborts === 0 && cell.ttl > 0;
  if (got.ended && got.published !== wantPublished) broken.push(`T3 published=${got.published}`);
  broken.push(...cleanup(cell, got, left), ...reentrant(cell, got));
  return broken;
}

function cleanup(cell: Cell, got: Played, left: boolean[]): string[] {
  const broken: string[] = [];
  const stillIn = left.filter((l) => !l).length;
  const keep = held(cell) && got.loadAborts === 0;
  if (got.ended === keep) broken.push(`T4 key ended=${got.ended}`);
  if (got.readers !== (keep ? stillIn : 0)) broken.push(`T4 readers=${got.readers}`);
  for (const i of [0, 1]) {
    const probeLeft = i === 0 && cell.probe.startsWith("caller") && cell.aborts[0] === NEVER;
    const want = (probeLeft ? 1 : 0) + (keep && left[i] !== true ? 1 : 0);
    if (got.listeners[i] !== want) broken.push(`T4 listeners ${i}=${got.listeners[i]}`);
  }
  return broken;
}

function reentrant(cell: Cell, got: Played): string[] {
  if (got.retry === undefined) return [];
  const broken: string[] = [];
  if (cell.probe === "load-abort" && got.retryLoads !== 1) broken.push("T5 no new read");
  if (got.retryJoined === "old" && got.loadAborts > 0) broken.push("T5 joined an abandoned read");
  const mayHang = got.retryJoined === "old" && held(cell) && got.loadAborts === 0;
  if (got.retry.state === "pending" && !mayHang) broken.push("T5 hangs");
  return broken;
}

for (const load of loads)
  for (const ttl of [0, 50_000])
    for (const probe of probes)
      void test(`T: load ${load}, ttl ${ttl}, probe ${probe}: every abort schedule`, async () => {
        const failures: string[] = [];
        for (const a0 of offsets)
          for (const a1 of offsets) {
            const cell: Cell = { load, ttl, probe, aborts: [a0, a1] };
            const broken = rules(cell, await play(cell));
            if (broken.length > 0) failures.push(`aborts ${a0}/${a1}: ${broken.join(", ")}`);
          }
        assert.deepEqual(failures, []);
      });
