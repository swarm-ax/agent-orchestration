import assert from "node:assert/strict";
import test from "node:test";

import { BatchObserver } from "./batch-observer.ts";
import { ForgeClient } from "./forge-client.ts";
import { Singleflight } from "./singleflight.ts";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function repoFromBody(body: BodyInit | null | undefined): string {
  const query = (JSON.parse(typeof body === "string" ? body : "{}") as { query: string }).query;
  const start = query.indexOf('owner: "') + 8;
  const owner = query.slice(start, query.indexOf('"', start));
  const nStart = query.indexOf('name: "') + 7;
  const name = query.slice(nStart, query.indexOf('"', nStart));
  return `${owner}/${name}`;
}

void test("concurrent land-check joining board TTL hit revalidates live", async () => {
  let now = 10;
  let calls = 0;
  const fetchImpl: typeof fetch = () => {
    calls++;
    const state = calls === 1 ? "OPEN" : "MERGED";
    return Promise.resolve(jsonResponse({ data: { repository: { r1: { pullState: state } } } }));
  };
  const observer = new BatchObserver({
    client: new ForgeClient({
      fetchImpl,
      nowMs: () => now,
      singleflight: new Singleflight({ freshTtlMs: 100, nowMs: () => now }),
    }),
    nowMs: () => now,
    // Past the fresh window by now = 20, so board reads; an observation is fresh under 5 ms (R6).
    freshTtlMs: 5,
    maxConcurrency: 1,
  });

  await observer.observe([{ repo: "org/app", number: 1 }], { mode: "board" });
  assert.equal(calls, 1);

  now = 20;
  const [board, land] = await Promise.all([
    observer.observe([{ repo: "org/app", number: 1 }], { mode: "board" }),
    observer.observe([{ repo: "org/app", number: 1 }], { mode: "land-check" }),
  ]);
  assert.equal(calls, 2);
  assert.equal(board.items[0]?.state, "open");
  assert.equal(land.items[0]?.state, "merged");
  assert.equal(land.items[0].stale, false);
  assert.equal(land.items[0].fetchedAtMs, 20);
});

void test("single HTTP 429 rateLimitWaitMs counts once per coalesced HTTP request", async () => {
  for (const secondMode of ["land-check", "board"] as const) {
    let calls = 0;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const fetchImpl: typeof fetch = async () => {
      calls++;
      entered.resolve();
      await gate.promise;
      return new Response("limited", { status: 429, headers: { "retry-after": "2" } });
    };
    const observer = new BatchObserver({
      client: new ForgeClient({ fetchImpl }),
      freshTtlMs: 0,
      maxConcurrency: 1,
    });
    const first = observer.observe([{ repo: "org/app", number: 1 }], { mode: "board" });
    await entered.promise;
    const second = observer.observe([{ repo: "org/app", number: 1 }], { mode: secondMode });
    gate.resolve();
    await Promise.allSettled([first, second]);
    assert.equal(calls, 1);
    assert.equal(observer.telemetry().requests, 1);
    assert.equal(observer.telemetry().rateLimitWaitMs, 2_000);
  }
});

void test("rejected observation skips unstarted exclusive batches but keeps shared ones", async () => {
  const seen: string[] = [];
  const fetchImpl: typeof fetch = (_url, init) => {
    const repo = repoFromBody(init?.body);
    seen.push(repo);
    if (repo === "org/a") {
      return Promise.resolve(jsonResponse({ errors: [{ message: "boom" }] }));
    }
    return Promise.resolve(jsonResponse({ data: { repository: { r1: { pullState: "OPEN" } } } }));
  };
  const observer = new BatchObserver({
    client: new ForgeClient({ fetchImpl }),
    freshTtlMs: 0,
    maxConcurrency: 1,
  });

  // Single observation: A errors, B and C must NOT hit the transport.
  await assert.rejects(() =>
    observer.observe(
      [
        { repo: "org/a", number: 1 },
        { repo: "org/b", number: 1 },
        { repo: "org/c", number: 1 },
      ],
      { mode: "land-check" },
    ),
  );
  assert.deepEqual(seen, ["org/a"]);
  assert.equal(observer.telemetry().requests, 1);
  assert.equal(observer.getCursor().cursor, 0);

  // When a second observation also waits on B, A failing cancels only C; B still runs.
  seen.length = 0;
  const failing = observer.observe(
    [
      { repo: "org/a", number: 1 },
      { repo: "org/b", number: 1 },
      { repo: "org/c", number: 1 },
    ],
    { mode: "land-check" },
  );
  const waitingOnB = observer.observe([{ repo: "org/b", number: 1 }], { mode: "land-check" });
  const [resFail, resB] = await Promise.allSettled([failing, waitingOnB]);
  assert.equal(resFail.status, "rejected");
  assert.equal(resB.status, "fulfilled");
  assert.deepEqual(seen, ["org/a", "org/b"]);
});
