// A caller's own listeners cannot keep a call from seeing its abort (A1a review round 3: R3-3).
// The table is in ~/.local/share/gate-architecture/607-reconcile/cases-a1a-reentry.md.
//
// Rule: a call registers its abort reaction so that no other listener on the same signal can stop
// it (`stopImmediatePropagation`), and releases it when the call settles. Axes: entry point
// (Singleflight.run, ForgeClient.graphql, observe board, observe land-check, and since A1b-1 an
// observe board or land-check `deadline`) x the caller's
// listener, registered before the call (none, stops propagation once, stops it every time) x
// when the signal aborts (before the call, in the same turn, while the forge read is held).
// Every cell rejects with the signal's reason, leaves only the caller's own persistent listener
// and holds no forge request.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { BatchObserver, buildBatchGraphqlDocument, ForgeClient, Singleflight } from "./entry.ts";

const repo = "acme/widgets";
const entries = [
  "run",
  "graphql",
  "observe board",
  "observe land-check",
  "observe board deadline",
  "observe land-check deadline",
] as const;
const listeners = ["none", "stops once", "stops always"] as const;
const timings = ["before call", "same turn", "while held"] as const;

/** A forge whose every request waits until its signal aborts. */
function heldForge() {
  const held = new Set<AbortSignal>();
  const fetchImpl: typeof fetch = (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal;
      if (signal.aborted) return reject(new Error("fetch aborted"));
      held.add(signal);
      signal.addEventListener("abort", () => {
        held.delete(signal);
        reject(new Error("fetch aborted"));
      });
    });
  return { held, fetchImpl };
}

function call(entry: (typeof entries)[number], signal: AbortSignal, fetchImpl: typeof fetch) {
  if (entry === "run")
    return new Singleflight<string>().run(
      "k",
      ({ signal: end }) => fetchImpl("https://example.test", { signal: end }).then(() => "v"),
      { signal },
    );
  const client = new ForgeClient({ fetchImpl });
  if (entry === "graphql") {
    const query = buildBatchGraphqlDocument("acme", "widgets", [1]);
    return client.graphql({ repo, priority: "P2", query, signal });
  }
  const mode = entry.startsWith("observe board") ? "board" : "land-check";
  const options = entry.endsWith("deadline") ? { deadline: signal } : { signal };
  return new BatchObserver({ client }).observe([{ repo, number: 1 }], { mode, ...options });
}

for (const entry of entries)
  for (const listener of listeners)
    for (const timing of timings)
      void test(`R3-3: ${entry}, caller listener ${listener}, aborted ${timing}`, async () => {
        const { held, fetchImpl } = heldForge();
        const controller = new AbortController();
        const reason = new Error("caller left");
        if (listener !== "none")
          controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation(), {
            once: listener === "stops once",
          });
        if (timing === "before call") controller.abort(reason);
        const outcome = call(entry, controller.signal, fetchImpl).then(
          () => "resolved",
          (error: unknown) => error,
        );
        if (timing === "while held") await setImmediate();
        if (timing !== "before call") controller.abort(reason);
        for (let i = 0; i < 4; i++) await setImmediate();
        // A board deadline answers with what it knows (A1b-1 rule R3); every other abort rejects.
        const want = entry === "observe board deadline" ? "resolved" : reason;
        assert.equal(await Promise.race([outcome, setImmediate("pending")]), want);
        const own = listener === "stops always" ? 1 : 0;
        assert.equal(
          getEventListeners(controller.signal, "abort").length,
          own,
          "only the caller's",
        );
        assert.equal(held.size, 0, "no forge request is held");
      });
