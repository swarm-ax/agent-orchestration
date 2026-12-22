// Callbacks inside a Singleflight transition (A1a review round 3: R3-1, R3-2). The table is in
// ~/.local/share/gate-architecture/607-reconcile/cases-a1a-reentry.md.
//
// Notification (R3-1): `flight.fail` notifies a snapshot of the readers taken when it is called,
// skipping a reader that left before its turn. A reader that joins from inside a callback is not
// notified by that call, so a callback that keeps joining cannot keep the loop alive.
// Exceptions (R3-2): the answer transition is exception-safe. If publishing the value throws (an
// injected clock), every reader still in the read rejects with that error, the key is forgotten
// and no listener stays. A reader's `onFail` that throws does not keep the others from being
// notified; the first error is rethrown to the load once every reader was notified.
//
// Axes (fail product): when the load calls `fail` (after 0-3 microtasks) x how it ends after that
// (resolve, reject) x what reader 0's `onFail` does (nothing, join the key with the same `onFail`,
// join once, leave, abort reader 1, abort both, throw) x whether reader 1 has a signal.
// Axes (publish product): the load resolves after 0-3 microtasks x readers (one with a signal,
// two with signals, one with a signal and one without) x the clock throws or not.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { Singleflight, type Flight, type RunOptions } from "./singleflight.ts";

const key = "k";
const failure = new Error("forge failed");
const thrown = new Error("onFail threw");
const actions = ["none", "join", "join once", "leave", "abort other", "abort both", "throw"];
const MAX_JOINS = 20; // a joining callback stops here; a correct snapshot never gets near it

const hops = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
const track = (promise: Promise<unknown>) => {
  const out = { state: "pending", value: undefined as unknown };
  promise.then(
    (value) => Object.assign(out, { state: "ok", value }),
    (value: unknown) => Object.assign(out, { state: "err", value }),
  );
  return out;
};
const settle = async () => {
  for (let i = 0; i < 16; i++) await Promise.resolve();
  await setImmediate();
};

for (const failAt of [0, 1, 2, 3])
  for (const ends of ["resolve", "reject"] as const)
    for (const action of actions)
      for (const second of ["signal", "no signal"] as const)
        void test(`F: fail after ${failAt}, then ${ends}; reader 0's onFail does ${action}; reader 1 ${second}`, async () => {
          const sf = new Singleflight<string>();
          const [c0, c1] = [new AbortController(), new AbortController()];
          const controllers = [c0, c1];
          const notified = [0, 0];
          let joins = 0;
          let failThrew: unknown;
          const joined: ReturnType<typeof track>[] = [];
          const load = async (flight: Flight) => {
            await hops(failAt);
            try {
              flight.fail(failure);
            } catch (error) {
              failThrew = error;
            }
            await hops(2);
            if (ends === "reject") throw failure;
            return "v";
          };
          const join = (onFail: () => void) => {
            if (++joins > MAX_JOINS) return;
            joined.push(track(sf.run(key, load, { onFail })));
          };
          const onFail0 = (): void => {
            notified[0] = (notified[0] ?? 0) + 1;
            if (action === "join") join(onFail0);
            if (action === "join once" && joins === 0) join(() => undefined);
            if (action === "leave" || action === "abort both") c0.abort("left 0");
            if (action === "abort other" || action === "abort both") c1.abort("left 1");
            if (action === "throw") throw thrown;
          };
          const options: RunOptions[] = [
            { signal: c0.signal, onFail: onFail0 },
            {
              ...(second === "signal" ? { signal: c1.signal } : {}),
              onFail: () => (notified[1] = (notified[1] ?? 0) + 1),
            },
          ];
          const outcomes = options.map((o) => track(sf.run(key, load, o)));
          await settle();
          const left1 =
            (action === "abort other" || action === "abort both") && second === "signal";
          assert.equal(joins <= 1, true, "a callback that joins is not notified by the same fail");
          assert.deepEqual(
            notified,
            [1, left1 ? 0 : 1],
            "each reader in the read once, unless it left",
          );
          assert.equal(failThrew, action === "throw" ? thrown : undefined);
          for (const outcome of [...outcomes, ...joined])
            assert.notEqual(outcome.state, "pending", "every reader settles");
          assert.equal(sf.inflight(key), undefined);
          for (const controller of controllers)
            assert.equal(getEventListeners(controller.signal, "abort").length, 0);
        });

const clock = new Error("clock");
for (const resolveAt of [0, 1, 2, 3])
  for (const readers of ["one", "two", "one and one without a signal"] as const)
    for (const throws of [true, false])
      void test(`P: resolve after ${resolveAt}, ${readers} reader(s), clock ${throws ? "throws" : "works"}`, async () => {
        const sf = new Singleflight<string>({
          freshTtlMs: 1000,
          nowMs: () => {
            if (throws) throw clock;
            return 0;
          },
        });
        const [c0, c1] = [new AbortController(), new AbortController()];
        const controllers = [c0, c1];
        const load = async () => {
          await hops(resolveAt);
          return "v";
        };
        const outcomes = [track(sf.run(key, load, { signal: c0.signal }))];
        if (readers === "two") outcomes.push(track(sf.run(key, load, { signal: c1.signal })));
        if (readers !== "one" && readers !== "two") outcomes.push(track(sf.run(key, load)));
        await settle();
        for (const outcome of outcomes)
          assert.deepEqual(
            outcome,
            throws ? { state: "err", value: clock } : { state: "ok", value: "v" },
          );
        assert.equal(sf.inflight(key), undefined, "the key is forgotten");
        assert.equal(sf.readers(key), 0);
        for (const controller of controllers)
          assert.equal(
            getEventListeners(controller.signal, "abort").length,
            0,
            "no listener stays",
          );
      });
