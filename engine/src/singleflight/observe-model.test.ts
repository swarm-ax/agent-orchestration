// Model-based test of BatchObserver's per-ref state machine (#1494 review round 3c): a reference
// model of the rules in ~/.local/share/gate-architecture/607-reconcile/cases-a1b-order.md
// ("Per-ref state machine") runs side by side with the real observer over every sequence of up to
// 3 steps of a reduced alphabet and 20 000 seeded random sequences of up to 12 steps. After each
// step it compares every call's outcome (items with their metadata, events with their cursor),
// known() for every ref, the refs the observer retains state for, and the reads in flight.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { ObserveResult, ObserveTarget } from "./batch-observer-query.ts";
import { BatchObserver, BurstShaper, ForgeClient } from "./entry.ts";

const fresh = 30_000;
const window = 330_000; // fresh + stale TTL: past it an observation is gone
const T0 = 1_000_000;
const refs = ["x1", "x2", "y1"] as const;
type Ref = (typeof refs)[number];
const repoOf = (ref: Ref) => (ref.startsWith("x") ? "org/x" : "org/y");
const numberOf = (ref: Ref) => Number(ref.slice(1));
type Meta = { readonly runId?: string; readonly attempt?: number };
type Value = { readonly state: "open" | "merged"; readonly head: string };
type Answer = Value | "absent";
type Step =
  | { kind: "call"; mode: "board" | "land-check"; refs: readonly Ref[]; meta: Meta }
  | { kind: "answer"; key: string; answers: Readonly<Partial<Record<Ref, Answer>>> | "fail" }
  | { kind: "seed"; ref: Ref; value: Value; ageMs: number }
  | { kind: "tick"; ms: number }
  | { kind: "abort" | "deadline"; call: number };

type Seen = Value & { readonly at: number };
type Call = {
  readonly id: number;
  readonly mode: "board" | "land-check";
  readonly refs: readonly Ref[];
  readonly meta: Meta;
  readonly waits: Set<string>; // batch keys of the reads it still waits for
  readonly answered: Set<Ref>; // refs its own reads answered
  status: "pending" | "resolved" | "rejected";
  out: string;
};
type Flight = { readonly refs: readonly Ref[]; seq: number; readonly readers: Call[] };

const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("no such step target");
  return value;
};
const metaText = (meta: Meta) => `${meta.runId}/${meta.attempt}`;
const batchKey = (repo: string, numbers: readonly number[]) => `${repo}:${numbers.join(",")}`;

/** The reference model: the rules O1-O7, E1-E2 and R6 written as directly as possible. */
class Model {
  now = T0;
  seq = 0;
  floor = 0;
  sweptAt = -Infinity;
  cursor = 0;
  readonly order = new Map<Ref, { seq: number; at: number }>();
  readonly answers = new Map<Ref, Seen>();
  readonly seeds = new Map<Ref, Seen>();
  readonly unannounced = new Set<Ref>();
  readonly cursorEntries = new Map<string, string>();
  readonly flights = new Map<string, Flight>();
  readonly calls: Call[] = [];

  current(ref: Ref): { item: Seen | undefined; answer: boolean } {
    const order = this.order.get(ref);
    if (order !== undefined && this.now - order.at < window)
      return { item: this.answers.get(ref), answer: true }; // a live forge answer, absent included
    return { item: this.seeds.get(ref), answer: false };
  }
  /** What overlaps list, whatever its age: a live answer (absent included), else the seed
   * written after the last answer, else the expired answer. */
  selected(ref: Ref): Seen | undefined {
    const order = this.order.get(ref);
    if (order !== undefined && this.now - order.at < window) return this.answers.get(ref);
    return this.seeds.get(ref) ?? this.answers.get(ref);
  }
  aged(item: Seen | undefined): (Seen & { stale: boolean }) | undefined {
    if (item === undefined) return undefined;
    const age = Math.max(0, this.now - item.at);
    return age >= window ? undefined : { ...item, stale: age >= fresh };
  }
  known(ref: Ref) {
    return this.aged(this.current(ref).item);
  }
  retained(): number {
    return this.order.size + this.unannounced.size;
  }
  sweep(): void {
    if (this.now - this.sweptAt < fresh) return;
    this.sweptAt = this.now;
    for (const [ref, { seq, at }] of this.order) {
      if (this.now - at < window) continue;
      this.unannounced.delete(ref);
      if (this.answers.has(ref)) continue;
      this.order.delete(ref);
      this.floor = Math.max(this.floor, seq);
    }
  }
  /** Starts a call; returns the batch keys of the reads it starts (not joins). */
  start(mode: Call["mode"], targets: readonly Ref[], meta: Meta): string[] {
    this.sweep();
    const call: Call = {
      id: this.calls.length,
      mode,
      refs: targets,
      meta,
      waits: new Set(),
      answered: new Set(),
      status: "pending",
      out: "",
    };
    this.calls.push(call);
    const reads = targets.filter((ref) => {
      if (mode === "land-check") return true;
      const item = this.current(ref).item;
      return item === undefined || Math.max(0, this.now - item.at) >= fresh;
    });
    const started: string[] = [];
    for (const repo of ["org/x", "org/y"]) {
      const numbers = reads
        .filter((ref) => repoOf(ref) === repo)
        .map(numberOf)
        .sort((a, b) => a - b);
      for (let i = 0; i < numbers.length; i += 2) {
        const batch = numbers.slice(i, i + 2);
        const key = batchKey(repo, batch);
        let flight = this.flights.get(key);
        if (flight === undefined) {
          const batchRefs = batch.map((n) => `${repo === "org/x" ? "x" : "y"}${n}` as Ref);
          flight = { refs: batchRefs, seq: 0, readers: [] };
          this.flights.set(key, flight);
          started.push(key);
        }
        flight.readers.push(call);
        call.waits.add(key);
      }
    }
    if (call.waits.size === 0) this.deliver(call);
    return started;
  }
  /** Reads are numbered in the order the forge receives them (O1). */
  sent(keys: readonly string[]): void {
    for (const key of keys) {
      const flight = this.flights.get(key);
      if (flight !== undefined) flight.seq = ++this.seq;
    }
  }
  answer(key: string, answers: Step & { kind: "answer" }): void {
    const flight = this.flights.get(key);
    if (flight === undefined) return;
    this.flights.delete(key);
    if (answers.answers === "fail") {
      for (const reader of flight.readers) {
        if (reader.mode === "land-check") this.reject(reader);
        else reader.waits.delete(key);
      }
    } else {
      for (const ref of flight.refs) {
        if (flight.seq <= this.floor || (this.order.get(ref)?.seq ?? 0) >= flight.seq) continue;
        this.order.set(ref, { seq: flight.seq, at: this.now });
        this.seeds.delete(ref); // the forge answer supersedes every earlier seed
        const value = answers.answers[ref] ?? "absent";
        if (value === "absent") {
          this.answers.delete(ref);
          this.unannounced.delete(ref);
        } else {
          this.answers.set(ref, { ...value, at: this.now });
          this.unannounced.add(ref);
        }
      }
      for (const reader of flight.readers) {
        for (const ref of flight.refs) reader.answered.add(ref);
        reader.waits.delete(key);
      }
    }
    for (const reader of flight.readers)
      if (reader.status === "pending" && reader.waits.size === 0) this.deliver(reader);
  }
  leave(call: Call): void {
    for (const key of call.waits) {
      const flight = this.flights.get(key);
      if (flight === undefined) continue;
      flight.readers.splice(flight.readers.indexOf(call), 1);
      if (flight.readers.length === 0) this.flights.delete(key); // its read is aborted
    }
    call.waits.clear();
  }
  reject(call: Call): void {
    call.status = "rejected";
    this.leave(call);
  }
  deadline(call: Call): void {
    if (call.mode === "land-check") return this.reject(call);
    this.leave(call);
    this.deliver(call);
  }
  deliver(call: Call): void {
    call.status = "resolved";
    const items: string[] = [];
    const events: string[] = [];
    for (const ref of call.refs) {
      const { item, answer } = this.current(ref);
      const known = this.aged(item);
      if (known === undefined) continue;
      items.push(`${ref}:${known.state}:${known.head}:${known.stale}:${metaText(call.meta)}`);
      if (!answer) continue;
      const due = this.unannounced.delete(ref);
      if (!due && !call.answered.has(ref)) continue;
      const cursorKey = `${ref}|${known.head}|${metaText(call.meta)}`;
      if (this.cursorEntries.get(cursorKey) === known.state) continue;
      this.cursorEntries.set(cursorKey, known.state);
      events.push(`${ref}:${known.state}:${known.head}:${metaText(call.meta)}#${++this.cursor}`);
    }
    call.out = `${items.sort().join(" ")} | ${events.join(" ")}`;
  }
}

const ticks = async () => {
  for (let i = 0; i < 6; i++) await setImmediate();
};
const pr = ({ state, head }: Value) => ({
  pullState: state === "open" ? "OPEN" : "MERGED",
  headRefOid: head,
  files: { nodes: [{ path: "f.ts" }] },
});

/** Runs `steps` against the model and the real observer, comparing after every step. */
async function run(t: TestContext, steps: readonly Step[], label: string): Promise<void> {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  try {
    const held = new Map<string, (response: Response) => void>();
    const sentLog: string[] = [];
    const fetchImpl: typeof fetch = (_url, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      const repo = body.includes('\\"y\\"') ? "org/y" : "org/x";
      const key = batchKey(
        repo,
        [1, 2].filter((n) => body.includes(`r${n}:`)),
      );
      sentLog.push(key);
      return new Promise((resolve, reject) => {
        held.set(key, resolve);
        init?.signal?.addEventListener("abort", () => {
          held.delete(key);
          reject(new Error("aborted"));
        });
      });
    };
    const shaper = new BurstShaper<() => void>({ capacity: 10_000, maxRate: 10_000 });
    const observer = new BatchObserver({ client: new ForgeClient({ fetchImpl, shaper }) });
    const model = new Model();
    const real: {
      status: Call["status"];
      out: string;
      abort: AbortController;
      deadline: AbortController;
    }[] = [];
    const show = (result: ObserveResult, refsOf: readonly Ref[]) => {
      const refOf = (repo: string, n: number) =>
        refsOf.find((r) => repoOf(r) === repo && numberOf(r) === n);
      const items = result.items.map(
        (i) => `${refOf(i.repo, i.number)}:${i.state}:${i.headRefOid}:${i.stale}:${metaText(i)}`,
      );
      const events = result.envelopes.map(
        (e) =>
          `${refOf(e.repo, e.number)}:${e.state}:${e.headRefOid}:${metaText({ ...(e.runId === undefined ? {} : { runId: e.runId }), ...(e.attempt === undefined ? {} : { attempt: e.attempt }) })}#${e.cursor}`,
      );
      return `${items.sort().join(" ")} | ${events.join(" ")}`;
    };
    for (const [index, step] of steps.entries()) {
      const at = `${label} step ${index + 1} ${JSON.stringify(step)}`;
      if (step.kind === "call") {
        const abort = new AbortController();
        const deadline = new AbortController();
        const box = { status: "pending" as Call["status"], out: "", abort, deadline };
        real.push(box);
        const targets: ObserveTarget[] = step.refs.map((ref) => ({
          repo: repoOf(ref),
          number: numberOf(ref),
          ...step.meta,
        }));
        const before = sentLog.length;
        observer
          .observe(targets, { mode: step.mode, signal: abort.signal, deadline: deadline.signal })
          .then(
            (result) => {
              box.status = "resolved";
              box.out = show(result, step.refs);
            },
            () => (box.status = "rejected"),
          );
        await ticks();
        const sent = sentLog.slice(before);
        const started = model.start(step.mode, step.refs, step.meta);
        assert.deepEqual([...sent].sort(), [...started].sort(), `${at}: reads sent`);
        model.sent(sent);
      } else if (step.kind === "answer") {
        const answers = step.answers;
        const respond = held.get(step.key);
        assert.ok(respond, `${at}: read in flight`);
        respond(
          answers === "fail"
            ? new Response("{}", { status: 502 })
            : Response.json({
                data: {
                  repository: Object.fromEntries(
                    must(step.key.split(":")[1])
                      .split(",")
                      .map((n) => {
                        const ref = `${step.key.startsWith("org/y") ? "y" : "x"}${n}` as Ref;
                        const value = answers[ref] ?? "absent";
                        return [`r${n}`, value === "absent" ? null : pr(value)];
                      }),
                  ),
                },
              }),
        );
        held.delete(step.key);
        await ticks();
        model.answer(step.key, step);
      } else if (step.kind === "seed") {
        const fetchedAtMs = Date.now() - step.ageMs;
        const { state, head } = step.value;
        observer.seedCache([
          {
            repo: repoOf(step.ref),
            number: numberOf(step.ref),
            kind: "pull_request",
            files: ["f.ts"],
            state,
            headRefOid: head,
            stale: false,
            fetchedAtMs,
          },
        ]);
        model.seeds.set(step.ref, { ...step.value, at: model.now - step.ageMs });
      } else if (step.kind === "tick") {
        t.mock.timers.tick(step.ms);
        model.now += step.ms;
      } else {
        const box = must(real[step.call]);
        const call = must(model.calls[step.call]);
        (step.kind === "abort" ? box.abort : box.deadline).abort(new Error(step.kind));
        await ticks();
        if (step.kind === "abort") model.reject(call);
        else model.deadline(call);
      }
      for (const [i, call] of model.calls.entries())
        assert.deepEqual(
          { status: must(real[i]).status, out: must(real[i]).out },
          { status: call.status, out: call.status === "resolved" ? call.out : "" },
          `${at}: call ${i}`,
        );
      for (const ref of refs) {
        const got = observer.known(repoOf(ref), numberOf(ref));
        const want = model.known(ref);
        assert.deepEqual(
          got && `${got.state}:${got.headRefOid}:${got.stale}`,
          want && `${want.state}:${want.head}:${want.stale}`,
          `${at}: known(${ref})`,
        );
      }
      assert.deepEqual(
        observer
          .cachedPullRequests()
          .map((e) => `${e.repo === "org/y" ? "y" : "x"}${e.number}:${e.headRefOid}`)
          .sort(),
        refs.flatMap((ref) => {
          const item = model.selected(ref);
          return item ? [`${ref}:${item.head}`] : [];
        }),
        `${at}: cachedPullRequests`,
      );
      const open = (["x1", "x2"] as const).filter((ref) => model.selected(ref)?.state === "open");
      assert.deepEqual(
        observer.detectOverlaps().overlaps,
        open.length > 1 ? [{ repo: "org/x", file: "f.ts", pullRequests: [1, 2] }] : [],
        `${at}: detectOverlaps`,
      );
      assert.equal(observer.retainedRefs(), model.retained(), `${at}: retained refs`);
      assert.deepEqual(
        [...held.keys()].sort(),
        [...model.flights.keys()].sort(),
        `${at}: reads in flight`,
      );
    }
  } finally {
    t.mock.timers.reset();
  }
}

/** The steps allowed after `model`, from the full or the reduced alphabet. */
function options(model: Model, full: boolean): Step[] {
  const out: Step[] = [];
  const metas: Meta[] = full
    ? [{}, { runId: "A" }, { attempt: 2 }, { runId: "B", attempt: 1 }]
    : [{}, { runId: "A" }];
  const refSets: Ref[][] = full
    ? [["x1"], ["x2"], ["x1", "x2"], ["x1", "y1"], ["x2", "y1"], ["x1", "x2", "y1"]]
    : [["x1"], ["x1", "x2"], ["x1", "y1"]];
  for (const mode of ["board", "land-check"] as const)
    for (const set of refSets)
      for (const meta of metas) out.push({ kind: "call", mode, refs: set, meta });
  const values: Answer[] = full
    ? [
        { state: "open", head: "h1" },
        { state: "merged", head: "h2" },
        { state: "open", head: "h3" },
        "absent",
      ]
    : [{ state: "open", head: "h1" }, { state: "merged", head: "h2" }, "absent"];
  for (const [key, flight] of model.flights) {
    out.push({ kind: "answer", key, answers: "fail" });
    for (const value of values) {
      const answers: Partial<Record<Ref, Answer>> = {};
      for (const ref of flight.refs)
        answers[ref] = ref === flight.refs[0] ? value : { state: "open", head: "h1" };
      out.push({ kind: "answer", key, answers });
    }
  }
  const seeds: [Value, number][] = full
    ? [
        [{ state: "merged", head: "s" }, 0],
        [{ state: "open", head: "s" }, 40_000],
        [{ state: "merged", head: "s" }, 400_000],
      ]
    : [
        [{ state: "merged", head: "s" }, 0],
        [{ state: "merged", head: "s" }, 400_000],
      ];
  for (const ref of full ? refs : (["x1"] as const))
    for (const [value, ageMs] of seeds) out.push({ kind: "seed", ref, value, ageMs });
  for (const ms of full ? [10, 30_000, 330_000] : [30_000, 330_000]) out.push({ kind: "tick", ms });
  for (const call of model.calls)
    if (call.status === "pending")
      for (const kind of ["abort", "deadline"] as const) out.push({ kind, call: call.id });
  return out;
}

/** Applies `step` to a model that only tracks what `options` needs (flights, calls). */
function advance(model: Model, step: Step): void {
  if (step.kind === "call") model.sent(model.start(step.mode, step.refs, step.meta));
  else if (step.kind === "answer") model.answer(step.key, step);
  else if (step.kind === "seed")
    model.seeds.set(step.ref, { ...step.value, at: model.now - step.ageMs });
  else if (step.kind === "tick") model.now += step.ms;
  else if (step.kind === "abort") model.reject(must(model.calls[step.call]));
  else model.deadline(must(model.calls[step.call]));
}

function replay(steps: readonly Step[]): Model {
  const model = new Model();
  for (const step of steps) advance(model, step);
  return model;
}

function* exhaustive(depth: number, prefix: Step[] = []): Generator<Step[]> {
  if (prefix.length > 0) yield prefix;
  if (prefix.length === depth) return;
  for (const step of options(replay(prefix), false)) yield* exhaustive(depth, [...prefix, step]);
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let r = Math.imul(a ^ (a >>> 15), 1 | a);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function randomSequence(seed: number): Step[] {
  const rng = mulberry32(seed);
  const model = new Model();
  const steps: Step[] = [];
  const length = 1 + Math.floor(rng() * 12);
  for (let i = 0; i < length; i++) {
    const choices = options(model, true);
    // Favour answers so reads settle; calls and the rest share the remaining weight.
    const answers = choices.filter((s) => s.kind === "answer");
    const pool = answers.length > 0 && rng() < 0.45 ? answers : choices;
    const step = must(pool[Math.floor(rng() * pool.length)]);
    steps.push(step);
    advance(model, step);
  }
  return steps;
}

const all = [...exhaustive(3)];
const chunk = 500;
for (let start = 0; start < all.length; start += chunk) {
  void test(`exhaustive sequences ${start + 1}-${Math.min(all.length, start + chunk)} of ${all.length}`, async (t) => {
    for (const [i, steps] of all.slice(start, start + chunk).entries())
      await run(t, steps, `E${start + i + 1}`);
  });
}
const randomCount = 20_000;
for (let start = 0; start < randomCount; start += chunk) {
  void test(`random sequences ${start + 1}-${start + chunk}`, async (t) => {
    for (let seed = start + 1; seed <= start + chunk; seed++)
      await run(t, randomSequence(seed), `seed ${seed}`);
  });
}
