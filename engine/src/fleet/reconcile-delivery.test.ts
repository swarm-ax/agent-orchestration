// The RPC delivery cells (#1494 review round 1, R1-1 across repositories): daemon.fleet.reconcile
// answers each ref by its age when the whole reply is assembled, not when its repository settled.
// Rows C1-C6 of cases.md "A1b round 1". org/a#1 has the cell's cache; org/b#1 (when listed) is
// uncached and the forge answers it 100 ms after T0, so the reply is assembled at T0 + 100. With
// `update`, a land-check reads org/a#1 at T0 + 50, after org/a settled and before the reply.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { BatchObserver, ForgeClient } from "../singleflight/entry.ts";
import { reconcileFleet } from "./reconcile.ts";

const node = { pullState: "OPEN", headRefOid: "sha", files: { nodes: [] } };
const ok = () =>
  new Response(JSON.stringify({ data: { repository: { r1: node } } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
const ticks = async () => {
  for (let i = 0; i < 8; i++) await setImmediate();
};

const cells = [
  // [row, org/a#1 age at T0, read of org/a fails, org/b listed, concurrent update, expected]
  ["C1", 29_950, false, false, false, "a1:fresh(seed)"],
  ["C2", 29_950, false, true, false, "a1:stale(seed) b1:fresh(read)"],
  ["C3", 29_950, false, true, true, "a1:fresh(z) b1:fresh(read)"],
  ["C4", 329_950, true, false, false, "a1:stale(seed)"],
  ["C5", 329_950, true, true, false, "b1:fresh(read)"],
  ["C6", 329_950, true, true, true, "a1:fresh(z) b1:fresh(read)"],
] as const;

for (const [row, ageMs, fails, slow, update, want] of cells) {
  void test(`${row}: org/a#1 ${ageMs} ms old${fails ? ", its read fails" : ""}${slow ? ", org/b answers at T0 + 100" : ""}${update ? ", a concurrent read" : ""}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const t0 = Date.now();
    let aReads = 0;
    const slowB: (() => void)[] = [];
    const fetchImpl: typeof fetch = (_url, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body.includes('\\"b\\"'))
        return new Promise((resolve) => slowB.push(() => resolve(ok())));
      return Promise.resolve(fails && aReads++ === 0 ? new Response("{}", { status: 502 }) : ok());
    };
    const observer = new BatchObserver({ client: new ForgeClient({ fetchImpl }) });
    observer.seedCache([
      { repo: "org/a", number: 1, state: "open", stale: false, fetchedAtMs: t0 - ageMs },
    ]);
    const deps = { observer, enabled: true, token: "t", concurrency: 2 };
    const wanted = slow ? { "org/a": [1], "org/b": [1] } : { "org/a": [1] };
    const reply = reconcileFleet(deps, wanted, 500);
    await ticks();
    t.mock.timers.tick(50);
    if (update) await observer.observe([{ repo: "org/a", number: 1 }], { mode: "land-check" });
    await ticks();
    t.mock.timers.tick(50);
    for (const answer of slowB.splice(0)) answer(); // org/b answers at T0 + 100
    await ticks();
    const result = await reply;
    assert.ok(!result.fallback);
    const source = (ts: string) => {
      const at = Date.parse(ts);
      return at === t0 - ageMs ? "seed" : at === t0 + 50 && update ? "z" : "read";
    };
    const got = Object.entries(result.states)
      .flatMap(([repo, refs]) =>
        Object.entries(refs).map(
          ([n, e]) => `${repo.slice(4)}${n}:${e.stale ? "stale" : "fresh"}(${source(e.ts)})`,
        ),
      )
      .sort()
      .join(" ");
    assert.equal(got, want);
  });
}
