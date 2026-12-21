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

void test("all-null TTL hit still triggers live land-check revalidation", async () => {
  let now = 10;
  let calls = 0;
  const fetchImpl: typeof fetch = () => {
    calls++;
    const payload =
      calls === 1
        ? { data: { repository: { r1: null } } }
        : { data: { repository: { r1: { pullState: "MERGED" } } } };
    return Promise.resolve(jsonResponse(payload));
  };
  const observer = new BatchObserver({
    client: new ForgeClient({
      fetchImpl,
      nowMs: () => now,
      singleflight: new Singleflight({ freshTtlMs: 100, nowMs: () => now }),
    }),
    nowMs: () => now,
    freshTtlMs: 0,
    maxConcurrency: 1,
  });

  await observer.observe([{ repo: "org/app", number: 1 }], { mode: "board" });
  now = 20;
  const [board, land] = await Promise.all([
    observer.observe([{ repo: "org/app", number: 1 }], { mode: "board" }),
    observer.observe([{ repo: "org/app", number: 1 }], { mode: "land-check" }),
  ]);
  assert.equal(calls, 2);
  assert.equal(board.items.length, 0);
  assert.equal(land.items[0]?.state, "merged");
  assert.equal(land.items[0].fetchedAtMs, 20);
});

void test("cancelled queued batch rejects cleanly so late land-check fetches B live", async () => {
  for (const outerTtlMs of [0, 100]) {
    for (const ticks of [19, 20, 21]) {
      let seenB = 0;
      const enteredA = Promise.withResolvers<void>();
      const releaseA = Promise.withResolvers<void>();
      const fetchImpl: typeof fetch = async (_url, init) => {
        const repo = repoFromBody(init?.body);
        if (repo === "org/a") {
          enteredA.resolve();
          await releaseA.promise;
          return jsonResponse({ errors: [{ message: "boom" }] });
        }
        seenB++;
        return jsonResponse({ data: { repository: { r1: { pullState: "OPEN" } } } });
      };
      const observer = new BatchObserver({
        client: new ForgeClient({ fetchImpl }),
        singleflight: new Singleflight({ freshTtlMs: outerTtlMs }),
        freshTtlMs: 0,
        maxConcurrency: 1,
      });
      const failing = observer.observe(
        [
          { repo: "org/a", number: 1 },
          { repo: "org/b", number: 1 },
        ],
        { mode: "land-check" },
      );
      await enteredA.promise;
      releaseA.resolve();
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      const lateB = await observer.observe([{ repo: "org/b", number: 1 }], { mode: "land-check" });
      await assert.rejects(() => failing);
      assert.equal(lateB.items[0]?.state, "open");
      assert.equal(seenB, 1);
      const boardB = await observer.observe([{ repo: "org/b", number: 1 }], { mode: "board" });
      assert.equal(boardB.items[0]?.state, "open");
    }
  }
});

void test("fromTtl retries share live:<cacheKey> and respect maxConcurrency and exact request count", async () => {
  let now = 10;
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const gate = Promise.withResolvers<void>();
  const fetchImpl: typeof fetch = async (_url, init) => {
    const repo = repoFromBody(init?.body);
    calls++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (calls > 1) await gate.promise;
    inFlight--;
    const state = repo === "org/a" && calls === 1 ? "OPEN" : "MERGED";
    return jsonResponse({ data: { repository: { r1: { pullState: state } } } });
  };
  const observer = new BatchObserver({
    client: new ForgeClient({
      fetchImpl,
      nowMs: () => now,
      singleflight: new Singleflight({ freshTtlMs: 100, nowMs: () => now }),
    }),
    nowMs: () => now,
    freshTtlMs: 0,
    maxConcurrency: 1,
  });

  await observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" });
  now = 20;
  const pBoard = observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" });
  const pLand1 = observer.observe([{ repo: "org/a", number: 1 }], { mode: "land-check" });
  const pLand2 = observer.observe([{ repo: "org/a", number: 1 }], { mode: "land-check" });
  const pB = observer.observe([{ repo: "org/b", number: 1 }], { mode: "land-check" });
  gate.resolve();
  const [, r1, r2, rB] = await Promise.all([pBoard, pLand1, pLand2, pB]);
  assert.equal(calls, 3);
  assert.equal(maxInFlight, 1);
  assert.equal(observer.telemetry().requests, 3);
  assert.equal(r1.items[0]?.state, "merged");
  assert.equal(r2.items[0]?.state, "merged");
  assert.equal(rB.items[0]?.state, "merged");
});

void test("shared fromTtl retry returning 429 counts rateLimitWaitMs once", async () => {
  let now = 10;
  let calls = 0;
  const fetchImpl: typeof fetch = () => {
    calls++;
    if (calls === 1) {
      return Promise.resolve(jsonResponse({ data: { repository: { r1: { pullState: "OPEN" } } } }));
    }
    return Promise.resolve(
      new Response("limited", { status: 429, headers: { "retry-after": "2" } }),
    );
  };
  const observer = new BatchObserver({
    client: new ForgeClient({
      fetchImpl,
      nowMs: () => now,
      singleflight: new Singleflight({ freshTtlMs: 100, nowMs: () => now }),
    }),
    nowMs: () => now,
    freshTtlMs: 0,
    maxConcurrency: 1,
  });

  await observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" });
  now = 20;
  const [b, l1, l2] = await Promise.allSettled([
    observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" }),
    observer.observe([{ repo: "org/a", number: 1 }], { mode: "land-check" }),
    observer.observe([{ repo: "org/a", number: 1 }], { mode: "land-check" }),
  ]);
  assert.equal(b.status, "fulfilled");
  assert.equal(l1.status, "rejected");
  assert.equal(l2.status, "rejected");
  assert.equal(calls, 2);
  assert.equal(observer.telemetry().rateLimitWaitMs, 2_000);
});

void test("board with aged cache for A still fetches B when A fails", async () => {
  let now = 10;
  const seen: string[] = [];
  const fetchImpl: typeof fetch = (_url, init) => {
    const repo = repoFromBody(init?.body);
    seen.push(repo);
    if (repo === "org/a") return Promise.resolve(jsonResponse({ errors: [{ message: "down" }] }));
    return Promise.resolve(jsonResponse({ data: { repository: { r1: { pullState: "OPEN" } } } }));
  };
  const observer = new BatchObserver({
    client: new ForgeClient({ fetchImpl, nowMs: () => now }),
    nowMs: () => now,
    freshTtlMs: 1_000,
    staleTtlMs: 60_000,
    maxConcurrency: 1,
  });
  observer.seedCache([
    { repo: "org/a", number: 1, kind: "pull_request", state: "open", stale: false, fetchedAtMs: 0 },
  ]);
  now = 5_000;
  const res = await observer.observe(
    [
      { repo: "org/a", number: 1 },
      { repo: "org/b", number: 1 },
    ],
    { mode: "board" },
  );
  assert.deepEqual(seen, ["org/a", "org/b"]);
  assert.equal(res.items.find((i) => i.repo === "org/a")?.stale, true);
  assert.equal(res.items.find((i) => i.repo === "org/b")?.stale, false);
  assert.equal(res.cursor, 1);
});

void test("failing A cancels queued B for co-flight land-check [A, B]", async () => {
  const seen: string[] = [];
  const enteredA = Promise.withResolvers<void>();
  const releaseA = Promise.withResolvers<void>();
  const fetchImpl: typeof fetch = async (_url, init) => {
    const repo = repoFromBody(init?.body);
    seen.push(repo);
    if (repo === "org/a") {
      enteredA.resolve();
      await releaseA.promise;
      return jsonResponse({ errors: [{ message: "boom" }] });
    }
    return jsonResponse({ data: { repository: { r1: { pullState: "OPEN" } } } });
  };
  const observer = new BatchObserver({
    client: new ForgeClient({ fetchImpl }),
    freshTtlMs: 0,
    maxConcurrency: 1,
  });
  const p1 = observer.observe([{ repo: "org/a", number: 1 }], { mode: "land-check" });
  await enteredA.promise;
  const p2 = observer.observe(
    [
      { repo: "org/a", number: 1 },
      { repo: "org/b", number: 1 },
    ],
    { mode: "land-check" },
  );
  releaseA.resolve();
  const [r1, r2] = await Promise.allSettled([p1, p2]);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "rejected");
  assert.deepEqual(seen, ["org/a"]);
  assert.equal(observer.getCursor().cursor, 0);
});

void test("aborted land-check does not enter fromTtl revalidation", async () => {
  let now = 10;
  const seen: string[] = [];
  const enteredB = Promise.withResolvers<void>();
  const releaseB = Promise.withResolvers<void>();
  const fetchImpl: typeof fetch = async (_url, init) => {
    const repo = repoFromBody(init?.body);
    seen.push(repo);
    if (repo === "org/b") {
      enteredB.resolve();
      await releaseB.promise;
      return jsonResponse({ errors: [{ message: "boom" }] });
    }
    return jsonResponse({ data: { repository: { r1: { pullState: "OPEN" } } } });
  };
  const observer = new BatchObserver({
    client: new ForgeClient({
      fetchImpl,
      nowMs: () => now,
      singleflight: new Singleflight({ freshTtlMs: 100, nowMs: () => now }),
    }),
    nowMs: () => now,
    freshTtlMs: 0,
    maxConcurrency: 1,
  });

  await observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" });
  now = 20;
  const pB = observer.observe([{ repo: "org/b", number: 1 }], { mode: "land-check" });
  await enteredB.promise;
  const pBoardA = observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" });
  const pLandBA = observer.observe(
    [
      { repo: "org/b", number: 1 },
      { repo: "org/a", number: 1 },
    ],
    { mode: "land-check" },
  );
  releaseB.resolve();
  const [rB, rBoardA, rBA] = await Promise.allSettled([pB, pBoardA, pLandBA]);
  assert.equal(rB.status, "rejected");
  assert.equal(rBoardA.status, "fulfilled");
  assert.equal(rBA.status, "rejected");
  assert.deepEqual(seen, ["org/a", "org/b"]);
});

void test("late land-check joining live retry via batch key deduplicates requests and 429 wait", async () => {
  for (const status of [200, 429] as const) {
    let now = 10;
    let calls = 0;
    const enteredRetry = Promise.withResolvers<void>();
    const releaseRetry = Promise.withResolvers<void>();
    const fetchImpl: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return jsonResponse({ data: { repository: { r1: { pullState: "OPEN" } } } });
      }
      enteredRetry.resolve();
      await releaseRetry.promise;
      if (status === 429) {
        return new Response("limited", { status: 429, headers: { "retry-after": "2" } });
      }
      return jsonResponse({ data: { repository: { r1: { pullState: "MERGED" } } } });
    };
    const observer = new BatchObserver({
      client: new ForgeClient({
        fetchImpl,
        nowMs: () => now,
        singleflight: new Singleflight({ freshTtlMs: 100, nowMs: () => now }),
      }),
      nowMs: () => now,
      freshTtlMs: 0,
      maxConcurrency: 2,
    });
    await observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" });
    now = 20;
    const pBoard = observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" });
    const pLand1 = observer.observe([{ repo: "org/a", number: 1 }], { mode: "land-check" });
    await enteredRetry.promise;
    const pLand2 = observer.observe([{ repo: "org/a", number: 1 }], { mode: "land-check" });
    releaseRetry.resolve();
    await Promise.allSettled([pBoard, pLand1, pLand2]);
    assert.equal(calls, 2);
    assert.equal(observer.telemetry().requests, 2);
    assert.equal(observer.telemetry().rateLimitWaitMs, status === 429 ? 2_000 : 0);
  }
});

void test("outer Singleflight stale-while-revalidate background refresh runs to completion", async () => {
  let now = 10;
  let calls = 0;
  const refreshDone = Promise.withResolvers<void>();
  const fetchImpl: typeof fetch = () => {
    calls++;
    const state = calls === 1 ? "OPEN" : "MERGED";
    if (calls === 2) refreshDone.resolve();
    return Promise.resolve(jsonResponse({ data: { repository: { r1: { pullState: state } } } }));
  };
  const observer = new BatchObserver({
    client: new ForgeClient({ fetchImpl, nowMs: () => now }),
    singleflight: new Singleflight({ freshTtlMs: 5, staleTtlMs: 100, nowMs: () => now }),
    nowMs: () => now,
    freshTtlMs: 0,
    maxConcurrency: 1,
  });

  await observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" });
  now = 20;
  const staleRes = await observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" });
  assert.equal(staleRes.items[0]?.state, "open");
  await refreshDone.promise;
  // Let the background refresh settle into Singleflight's cache, then observe again.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const refreshed = await observer.observe([{ repo: "org/a", number: 1 }], { mode: "board" });
  assert.equal(calls, 2);
  assert.equal(refreshed.items[0]?.state, "merged");
  assert.equal(observer.cachedPullRequests("org/a")[0]?.state, "merged");
});
