// Every exit of a keyed entry from the forge request queue (A1a review round 2: R2-4, R2-6). The
// table is in ~/.local/share/gate-architecture/607-reconcile/cases-a1a-exits.md.
//
// Rule E1: a map keyed by repo (BurstShaper's per-priority repo queues) drops a repo once its last
// request leaves, by any path: drained, cancelled, or cancelled while a forge backoff blocks
// draining. After every exit `stats().repos` is the number of repos that still queue a request.
// Rule E2: a ForgeClient request leaves no trace once it is out of the queue, by any path:
// admitted, dropped by an abort, refused by a full queue, or aborted before the call. No abort
// listener stays on the read's signal, the queue holds nothing for it, and no wake timer is left
// once nothing is pending.
// Rule E3 (A1a review round 3, R3-4): the wake timer belongs to the queue. Clients sharing one
// BurstShaper share one wake timer while anything is pending, and it is cleared once the last
// request leaves by any path: every request cancelled, some cancelled and the rest admitted when
// the backoff ends, or every request admitted when it ends.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";

import { BurstShaper, buildBatchGraphqlDocument, ForgeClient } from "./entry.ts";

const exits = ["drain", "cancel", "cancel in backoff", "drain part, cancel rest"] as const;

for (const exit of exits)
  for (const repos of [1, 3, 10_000])
    void test(`E1: ${repos} repo(s), ${exit}: no empty repo queue is kept`, () => {
      // "drain" admits everything; "drain part" admits only what an 8-token bucket holds.
      const capacity = exit === "drain" ? 4 * repos : 8;
      const shaper = new BurstShaper<number>({
        capacity,
        maxRate: capacity,
        maxEntries: repos * 2,
        nowMs: () => 1000,
      });
      if (exit === "cancel in backoff") shaper.recordRateLimit(60_000);
      const names = Array.from({ length: repos }, (_, i) => `acme/r${i}`);
      for (const [i, repo] of names.entries())
        for (const value of [2 * i, 2 * i + 1])
          assert.ok(shaper.enqueue({ repo, priority: "P2", cost: 1, value }));
      assert.equal(shaper.stats().repos, repos);
      if (exit !== "cancel") shaper.drain(); // in backoff it admits nothing
      if (exit !== "drain")
        for (const [i, repo] of names.entries()) {
          const first = shaper.cancel({ repo, priority: "P2", value: 2 * i });
          const kept = shaper.stats().repos;
          const second = shaper.cancel({ repo, priority: "P2", value: 2 * i + 1 });
          if (exit !== "drain part, cancel rest") {
            assert.ok(first && second);
            assert.equal(kept, repos - i, "a repo with one request left is kept");
            assert.equal(
              shaper.stats().repos,
              repos - i - 1,
              "the repo goes with its last request",
            );
          }
        }
      assert.equal(shaper.stats().pending, 0);
      assert.equal(shaper.stats().repos, 0, "every repo whose last request left is dropped");
    });

const query = buildBatchGraphqlDocument("acme", "widgets", [1]);
const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;

for (const exit of ["admitted", "dropped", "queue full", "aborted before"] as const)
  void test(`E2: a GraphQL request ${exit} leaves no listener, queue entry or timer`, async () => {
    const signals: AbortSignal[] = [];
    let now = 1000;
    const shaper = new BurstShaper<() => void>({
      capacity: 8,
      maxRate: 8,
      maxEntries: 1,
      nowMs: () => now,
    });
    if (exit !== "admitted") shaper.recordRateLimit(60_000);
    const fetchImpl: typeof fetch = (_url, init) => {
      if (init?.signal) signals.push(init.signal);
      return Promise.resolve(Response.json({ data: { a: 1 } }));
    };
    const client = new ForgeClient({ fetchImpl, shaper, nowMs: () => now });
    const before = timers();
    const controller = new AbortController();
    if (exit === "aborted before") controller.abort(new Error("gone"));
    const read = (repo: string) =>
      client.graphql({ repo, priority: "P2", query, signal: controller.signal });
    if (exit === "queue full") {
      const first = read("acme/a");
      await assert.rejects(read("acme/b"), { message: "Forge request queue is full" });
      controller.abort(new Error("gone"));
      await assert.rejects(first);
    } else if (exit === "admitted") {
      await read("acme/a");
      assert.equal(signals.length, 1);
      assert.equal(getEventListeners(signals[0] as AbortSignal, "abort").length, 0, "R2-6");
    } else {
      const pending = read("acme/a");
      controller.abort(new Error("gone"));
      await assert.rejects(pending);
    }
    now += 1;
    assert.deepEqual(
      { pending: shaper.stats().pending, repos: shaper.stats().repos, timers: timers() - before },
      { pending: 0, repos: 0, timers: 0 },
    );
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

const e3Exits = [
  "all cancelled",
  "half cancelled, rest admitted",
  "all admitted",
  "admitted by a later request's drain",
] as const;
for (const exit of e3Exits)
  for (const clients of [1, 10, 100])
    void test(`E3: ${clients} client(s) sharing one queue, ${exit}: one wake timer, then none`, async () => {
      // An injected clock: nothing drains until the test moves it past the backoff. Then the
      // queue's timer admits the rest, or, in the last exit, a later request's drain does before
      // the timer fires. The bucket holds every request, so one drain admits them all.
      const later = exit === "admitted by a later request's drain";
      let now = 1000;
      const nowMs = () => now;
      const shaper = new BurstShaper<() => void>({
        capacity: 512,
        maxRate: 512,
        maxEntries: 256,
        nowMs,
      });
      shaper.recordRateLimit(exit === "all cancelled" || later ? 60_000 : 5);
      const fetchImpl: typeof fetch = () => Promise.resolve(Response.json({ data: { a: 1 } }));
      const before = timers();
      const controllers = Array.from({ length: clients }, () => new AbortController());
      const read = (i: number, signal?: AbortSignal) =>
        new ForgeClient({ fetchImpl, shaper, nowMs })
          .graphql({ repo: `acme/r${i}`, priority: "P2", query, ...(signal ? { signal } : {}) })
          .then(
            () => "admitted",
            () => "cancelled",
          );
      const reads = controllers.map((controller, i) => read(i, controller.signal));
      await Promise.resolve();
      assert.equal(timers() - before, 1, "one wake timer for the queue");
      const cancel =
        exit === "all cancelled" ? clients : exit.startsWith("half") ? Math.floor(clients / 2) : 0;
      for (const controller of controllers.slice(0, cancel)) controller.abort("left");
      now += 60_000; // past either backoff
      if (later) reads.push(read(clients));
      const outcomes = await Promise.all(reads);
      assert.equal(outcomes.filter((o) => o === "cancelled").length, cancel);
      assert.deepEqual(
        { pending: shaper.stats().pending, repos: shaper.stats().repos, timers: timers() - before },
        { pending: 0, repos: 0, timers: 0 },
      );
    });
