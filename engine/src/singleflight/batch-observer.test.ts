import assert from "node:assert/strict";
import test from "node:test";

import { BatchObserver, buildBatchedRepoQuery, formatObserverCursorKey } from "./batch-observer.ts";
import { BurstShaper } from "./burst-shaper.ts";
import { ForgeClient } from "./forge-client.ts";
import { Singleflight } from "./singleflight.ts";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function repoBatchPayload(
  numbers: readonly number[],
  state: "OPEN" | "CLOSED" | "MERGED" = "OPEN",
  filesByPr: Readonly<Record<number, readonly string[]>> = {},
) {
  const repository: Record<string, unknown> = {};
  for (const num of numbers) {
    repository[`r${num}`] = {
      pullState: state,
      headRefOid: `sha-${num}`,
      baseRefName: "main",
      files: { nodes: (filesByPr[num] ?? []).map((path) => ({ path })) },
    };
  }
  return { data: { repository } };
}

function bodyText(init: RequestInit | undefined): string {
  return typeof init?.body === "string" ? init.body : "{}";
}

function parseQueryNumbers(body: string): { repo: string; numbers: number[] } {
  const parsed = JSON.parse(body) as { query: string };
  const ownerStart = parsed.query.indexOf('owner: "') + 8;
  const ownerEnd = parsed.query.indexOf('"', ownerStart);
  const nameStart = parsed.query.indexOf('name: "') + 7;
  const nameEnd = parsed.query.indexOf('"', nameStart);
  const numbers: number[] = [];
  for (const part of parsed.query.split(": issueOrPullRequest").slice(0, -1)) {
    const idx = part.lastIndexOf("r");
    const value = Number(part.slice(idx + 1));
    if (Number.isInteger(value) && value > 0) numbers.push(value);
  }
  return {
    repo: `${parsed.query.slice(ownerStart, ownerEnd)}/${parsed.query.slice(nameStart, nameEnd)}`,
    numbers,
  };
}

void test("buildBatchedRepoQuery aliases numbers and validates identifiers", () => {
  const query = buildBatchedRepoQuery("org", "repo", [1, 2]);
  assert.ok(query.includes("r1: issueOrPullRequest(number: 1)"));
  assert.ok(query.includes("r2: issueOrPullRequest(number: 2)"));
  assert.throws(() => buildBatchedRepoQuery("-bad", "repo", [1]), RangeError);
  assert.throws(() => buildBatchedRepoQuery("org", "repo", []), RangeError);
  assert.throws(() => buildBatchedRepoQuery("org", "repo", [0]), RangeError);
});

void test("100-repo cold board batches per repo with bounded concurrency and emits informational envelopes", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  let releaseWave!: () => void;
  const wave = new Promise<void>((resolve) => {
    releaseWave = resolve;
  });
  const fetchImpl: typeof fetch = async (_url, init) => {
    calls++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (inFlight === 8) releaseWave();
    if (calls <= 8) await wave;
    const { numbers } = parseQueryNumbers(bodyText(init));
    inFlight--;
    return jsonResponse(repoBatchPayload(numbers, "OPEN"));
  };

  const shaper = new BurstShaper<() => void>({ capacity: 200, maxRate: 200 });
  const client = new ForgeClient({ fetchImpl, shaper });
  const observer = new BatchObserver({
    client,
    shaper,
    maxBatchSize: 50,
    maxConcurrency: 8,
    freshTtlMs: 30_000,
  });

  const targets = Array.from({ length: 100 }, (_, i) => ({
    repo: `org/repo-${String(i).padStart(3, "0")}`,
    number: 1,
    runId: "run-1",
    attempt: 1,
  }));

  const first = await observer.observe(targets, { mode: "board" });
  assert.equal(calls, 100);
  assert.ok(maxInFlight <= 8 && maxInFlight >= 2, `maxInFlight=${maxInFlight}`);
  assert.equal(first.items.length, 100);
  assert.equal(first.envelopes.length, 100);
  assert.equal(first.cursor, 100);
  for (const env of first.envelopes) {
    assert.equal(env.requiresResponse, false);
    assert.equal(env.requestsWork, false);
    assert.equal(
      env.key,
      formatObserverCursorKey({
        repo: env.repo,
        number: env.number,
        head: env.headRefOid,
        run: env.runId,
        attempt: env.attempt,
      }),
    );
  }

  // Repeat poll within TTL serves fresh cache with zero extra calls and zero duplicate envelopes.
  const second = await observer.observe(targets, { mode: "board" });
  assert.equal(calls, 100);
  assert.equal(second.envelopes.length, 0);
  assert.equal(second.telemetry.cacheHits, 100);
  assert.equal(second.cursor, 100);
});

void test("board mode serves aged cache as stale when busy or rate-limited; land-check revalidates via 304", async () => {
  let now = 1_000;
  let calls = 0;
  let return304 = false;
  let return429 = false;
  const fetchImpl: typeof fetch = (_url, init) => {
    calls++;
    if (return429) {
      return Promise.resolve(
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "2" },
        }),
      );
    }
    if (return304) return Promise.resolve(new Response(null, { status: 304 }));
    const { numbers } = parseQueryNumbers(bodyText(init));
    return Promise.resolve(
      jsonResponse(
        repoBatchPayload(numbers, "OPEN", { 1: ["src/shared.ts"], 2: ["src/shared.ts"] }),
        200,
        { etag: '"v1"' },
      ),
    );
  };

  const shaper = new BurstShaper<() => void>({ capacity: 16, maxRate: 16, nowMs: () => now });
  const client = new ForgeClient({ fetchImpl, shaper, nowMs: () => now });
  const observer = new BatchObserver({
    client,
    shaper,
    nowMs: () => now,
    freshTtlMs: 1_000,
    staleTtlMs: 60_000,
  });
  const targets = [
    { repo: "org/app", number: 1 },
    { repo: "org/app", number: 2 },
  ];

  // Initial cold fetch populates cache and PR file overlap metadata.
  const initial = await observer.observe(targets, { mode: "board" });
  assert.equal(calls, 1);
  assert.equal(
    initial.items.every((item) => !item.stale),
    true,
  );
  assert.deepEqual(observer.detectOverlaps("org/app"), {
    overlaps: [{ repo: "org/app", file: "src/shared.ts", pullRequests: [1, 2] }],
    incomplete: true,
    truncatedPullRequests: [],
    renamesUnknownPullRequests: [
      { repo: "org/app", number: 1 },
      { repo: "org/app", number: 2 },
    ],
    apiCalls: 0,
  });

  // Advance past fresh TTL into aged cache window.
  now += 5_000;

  // Board mode when busy serves aged cache explicitly marked stale with zero network calls.
  const staleBoard = await observer.observe(targets, { mode: "board", busy: true });
  assert.equal(calls, 1);
  assert.equal(
    staleBoard.items.every((item) => item.stale),
    true,
  );
  assert.equal(staleBoard.telemetry.staleServed, 2);

  // Land-check mode ignores aged cache and performs live conditional revalidation (304).
  return304 = true;
  const revalidated = await observer.observe(targets, { mode: "land-check" });
  assert.equal(calls, 2);
  assert.equal(
    revalidated.items.every((item) => !item.stale),
    true,
  );
  assert.equal(revalidated.telemetry.revalidated304, 1);
  assert.equal(revalidated.envelopes.length, 0);
  assert.equal(revalidated.telemetry.dedupedPolls, 2);

  // On 429 rate limit: board mode falls back to aged cache with rateLimitWaitMs recorded.
  return304 = false;
  return429 = true;
  now += 5_000;
  const fallback = await observer.observe(targets, { mode: "board" });
  assert.equal(calls, 3);
  assert.equal(
    fallback.items.every((item) => item.stale),
    true,
  );
  assert.equal(fallback.telemetry.rateLimitWaitMs, 2_000);

  // On 429 rate limit: land-check mode MUST reject instead of serving stale cache as fresh.
  now += 2_000;
  await assert.rejects(() => observer.observe(targets, { mode: "land-check" }));
});

void test("cursor advances monotonically on real transitions and deduplicates unchanged polls", () => {
  const observer = new BatchObserver({
    client: new ForgeClient(),
    nowMs: () => 123,
  });

  const first = observer.advanceCursor({
    repo: "org/repo",
    number: 42,
    state: "open",
    headRefOid: "abc",
    runId: "r1",
    attempt: 1,
  });
  assert.equal(first.changed, true);
  assert.equal(first.cursor, 1);
  assert.deepEqual(first.envelope, {
    cursor: 1,
    key: JSON.stringify(["org/repo", 42, "abc", "r1", 1]),
    repo: "org/repo",
    number: 42,
    state: "open",
    previousState: undefined,
    headRefOid: "abc",
    runId: "r1",
    attempt: 1,
    atMs: 123,
    requiresResponse: false,
    requestsWork: false,
  });

  const dup = observer.advanceCursor({
    repo: "org/repo",
    number: 42,
    state: "open",
    headRefOid: "abc",
    runId: "r1",
    attempt: 1,
  });
  assert.equal(dup.changed, false);
  assert.equal(dup.cursor, 1);
  assert.equal(dup.envelope, null);

  const merged = observer.advanceCursor({
    repo: "org/repo",
    number: 42,
    state: "merged",
    headRefOid: "abc",
    runId: "r1",
    attempt: 1,
  });
  assert.equal(merged.changed, true);
  assert.equal(merged.cursor, 2);
  assert.equal(merged.envelope?.previousState, "open");
  assert.equal(observer.telemetry().dedupedPolls, 1);
  assert.equal(observer.telemetry().emittedEnvelopes, 2);
});

void test("issues without head or run stay distinct and stale 429 fallback never advances cursor", async () => {
  let now = 1_000;
  let rateLimit = false;
  const fetchImpl: typeof fetch = (_url, init) => {
    if (rateLimit) {
      return Promise.resolve(
        new Response("limited", { status: 429, headers: { "retry-after": "5" } }),
      );
    }
    const { numbers } = parseQueryNumbers(bodyText(init));
    const repository: Record<string, unknown> = {};
    for (const num of numbers) repository[`r${num}`] = { issueState: "OPEN" };
    return Promise.resolve(jsonResponse({ data: { repository } }));
  };
  const shaper = new BurstShaper<() => void>({ capacity: 16, maxRate: 16, nowMs: () => now });
  const observer = new BatchObserver({
    client: new ForgeClient({ fetchImpl, shaper, nowMs: () => now }),
    shaper,
    nowMs: () => now,
    freshTtlMs: 1_000,
    staleTtlMs: 60_000,
  });
  const issues = [
    { repo: "org/repo", number: 1 },
    { repo: "org/repo", number: 2 },
  ];
  const poll1 = await observer.observe(issues, { mode: "board" });
  assert.equal(poll1.envelopes.length, 2);
  assert.equal(poll1.cursor, 2);

  now += 2_000;
  const poll2 = await observer.observe(issues, { mode: "board" });
  assert.equal(poll2.envelopes.length, 0);
  assert.equal(poll2.cursor, 2);

  // Pre-seeded item hitting 429 fallback returns stale: true and MUST NOT emit or advance cursor.
  observer.seedCache([
    {
      repo: "org/repo",
      number: 9,
      kind: "issue",
      state: "open",
      stale: false,
      fetchedAtMs: now - 5_000,
    },
  ]);
  rateLimit = true;
  const fallback = await observer.observe([{ repo: "org/repo", number: 9 }], { mode: "board" });
  assert.equal(fallback.items[0]?.stale, true);
  assert.equal(fallback.envelopes.length, 0);
  assert.equal(fallback.cursor, 2);
});

void test("land-check rejects invalid payloads before saving ETag and marks truncated/rename-unknown incomplete", async () => {
  const seenIfNoneMatch: (string | null)[] = [];
  let mode: "empty" | "missing-alias" | "malformed-node" | "truncated" = "empty";
  const fetchImpl: typeof fetch = (_url, init) => {
    seenIfNoneMatch.push(new Headers(init?.headers).get("If-None-Match"));
    if (mode === "empty") return Promise.resolve(jsonResponse({}));
    if (mode === "missing-alias") {
      return Promise.resolve(jsonResponse({ data: { repository: {} } }, 200, { etag: '"bad"' }));
    }
    if (mode === "malformed-node") {
      return Promise.resolve(
        jsonResponse({ data: { repository: { r7: { headRefOid: "sha-7" } } } }, 200, {
          etag: '"bad2"',
        }),
      );
    }
    return Promise.resolve(
      jsonResponse({
        data: {
          repository: {
            r7: {
              pullState: "OPEN",
              headRefOid: "sha-7",
              baseRefName: "main",
              files: { pageInfo: { hasNextPage: true }, nodes: [{ path: "src/a.ts" }] },
            },
          },
        },
      }),
    );
  };
  const observer = new BatchObserver({
    client: new ForgeClient({ fetchImpl }),
    freshTtlMs: 30_000,
  });
  await assert.rejects(() =>
    observer.observe([{ repo: "org/repo", number: 7 }], { mode: "land-check" }),
  );
  mode = "missing-alias";
  await assert.rejects(() =>
    observer.observe([{ repo: "org/repo", number: 7 }], { mode: "land-check" }),
  );
  mode = "malformed-node";
  await assert.rejects(() =>
    observer.observe([{ repo: "org/repo", number: 7 }], { mode: "land-check" }),
  );
  assert.equal(observer.getCursor().cursor, 0);
  assert.equal(observer.telemetry().revalidated304, 0);
  // None of the rejected responses saved an ETag, so every request sent no If-None-Match.
  assert.deepEqual(seenIfNoneMatch, [null, null, null]);

  mode = "truncated";
  const res = await observer.observe([{ repo: "org/repo", number: 7 }], { mode: "land-check" });
  assert.equal(seenIfNoneMatch[3], null);
  assert.equal(res.items[0]?.filesTruncated, true);
  assert.equal(res.items[0].renamesKnown, false);
  assert.deepEqual(observer.detectOverlaps("org/repo"), {
    overlaps: [],
    incomplete: true,
    truncatedPullRequests: [{ repo: "org/repo", number: 7 }],
    renamesUnknownPullRequests: [{ repo: "org/repo", number: 7 }],
    apiCalls: 0,
  });
});

void test("maxConcurrency is shared across concurrent observe calls on the same instance", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const resolvers: (() => void)[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise<void>((resolve) => {
      resolvers.push(resolve);
      if (resolvers.length === 1) queueMicrotask(() => resolvers.shift()?.());
    });
    const { numbers } = parseQueryNumbers(bodyText(init));
    inFlight--;
    const next = resolvers.shift();
    if (next !== undefined) queueMicrotask(next);
    return jsonResponse(repoBatchPayload(numbers, "OPEN"));
  };
  const shaper = new BurstShaper<() => void>({ capacity: 16, maxRate: 16 });
  const observer = new BatchObserver({
    client: new ForgeClient({ fetchImpl, shaper }),
    shaper,
    maxConcurrency: 1,
  });
  await Promise.all([
    observer.observe([{ repo: "org/one", number: 1 }], { mode: "board" }),
    observer.observe([{ repo: "org/two", number: 2 }], { mode: "board" }),
  ]);
  assert.equal(maxInFlight, 1);
});

void test("concurrent land-check calls for same item preserve per-caller runId and attempt envelopes", async () => {
  const fetchImpl: typeof fetch = (_url, init) => {
    const { numbers } = parseQueryNumbers(bodyText(init));
    return Promise.resolve(jsonResponse(repoBatchPayload(numbers, "OPEN")));
  };
  const observer = new BatchObserver({
    client: new ForgeClient({ fetchImpl }),
    freshTtlMs: 30_000,
  });
  const [resA, resB] = await Promise.all([
    observer.observe([{ repo: "org/repo", number: 1, runId: "run-a", attempt: 1 }], {
      mode: "land-check",
    }),
    observer.observe([{ repo: "org/repo", number: 1, runId: "run-b", attempt: 2 }], {
      mode: "land-check",
    }),
  ]);
  assert.equal(resA.items[0]?.runId, "run-a");
  assert.equal(resA.items[0].attempt, 1);
  assert.equal(resA.envelopes[0]?.runId, "run-a");
  assert.equal(resB.items[0]?.runId, "run-b");
  assert.equal(resB.items[0].attempt, 2);
  assert.equal(resB.envelopes[0]?.runId, "run-b");
  // A caller that omits a field never receives another caller's value for it (R3B-1).
  const [resC, resD] = await Promise.all([
    observer.observe([{ repo: "org/repo", number: 2, runId: "run-c" }], { mode: "land-check" }),
    observer.observe([{ repo: "org/repo", number: 2, runId: "run-d", attempt: 4 }], {
      mode: "land-check",
    }),
  ]);
  assert.deepEqual(
    [resC.items[0]?.attempt, resC.envelopes[0]?.attempt, resD.items[0]?.attempt],
    [undefined, undefined, 4],
  );
  const later = await observer.observe([{ repo: "org/repo", number: 2 }]);
  assert.deepEqual([later.items[0]?.runId, later.items[0]?.attempt], [undefined, undefined]);
});

void test("out-of-order batch result never overwrites newer state or moves cursor backwards", async () => {
  let now = 10;
  let repoACalls = 0;
  const repoBGate = Promise.withResolvers<void>();
  const repoAResolved = Promise.withResolvers<void>();
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { repo, numbers } = parseQueryNumbers(bodyText(init));
    if (repo === "org/repo-a") {
      repoACalls++;
      if (repoACalls === 1) {
        const res = jsonResponse(repoBatchPayload(numbers, "OPEN"));
        repoAResolved.resolve();
        return res;
      }
      return jsonResponse(repoBatchPayload(numbers, "MERGED"));
    }
    await repoBGate.promise;
    return jsonResponse(repoBatchPayload(numbers, "OPEN"));
  };

  const observer = new BatchObserver({
    client: new ForgeClient({ fetchImpl, nowMs: () => now }),
    nowMs: () => now,
    freshTtlMs: 0,
  });

  // Batch 1 requests repo-a (open at t=10) and repo-b (held open).
  const batch1 = observer.observe(
    [
      { repo: "org/repo-a", number: 1 },
      { repo: "org/repo-b", number: 1 },
    ],
    { mode: "land-check" },
  );
  await repoAResolved.promise;
  // Let batch 1's repo-a fetch settle completely so batch 2 performs a fresh HTTP fetch.
  await new Promise<void>((resolve) => setImmediate(resolve));

  // Batch 2 observes repo-a as merged at t=20 and commits cursor=1.
  now = 20;
  const batch2 = await observer.observe([{ repo: "org/repo-a", number: 1 }], {
    mode: "land-check",
  });
  assert.equal(batch2.cursor, 1);
  assert.equal(batch2.items[0]?.state, "merged");

  // Releasing repo-b lets batch 1 finish; its stale repo-a "open" must NOT overwrite "merged".
  repoBGate.resolve();
  const res1 = await batch1;
  const repoAFromBatch1 = res1.items.find((item) => item.repo === "org/repo-a");
  assert.equal(repoAFromBatch1?.stale, true);
  assert.equal(
    res1.envelopes.some((env) => env.repo === "org/repo-a"),
    false,
  );
  const cachedA = observer.cachedPullRequests("org/repo-a");
  assert.equal(cachedA[0]?.state, "merged");
  assert.equal(observer.getCursor().cursor, 2); // only repo-b advanced from 1 -> 2
});

void test("land-check bypasses ForgeClient Singleflight TTL while still coalescing concurrent calls", async () => {
  let now = 10;
  let calls = 0;
  const fetchImpl: typeof fetch = (_url, init) => {
    calls++;
    const { numbers } = parseQueryNumbers(bodyText(init));
    return Promise.resolve(
      jsonResponse(repoBatchPayload(numbers, calls === 1 ? "OPEN" : "MERGED")),
    );
  };
  const observer = new BatchObserver({
    client: new ForgeClient({
      fetchImpl,
      nowMs: () => now,
      singleflight: new Singleflight({ freshTtlMs: 100, nowMs: () => now }),
    }),
    nowMs: () => now,
    freshTtlMs: 100,
  });

  // Two concurrent land-check calls coalesce onto 1 live HTTP request.
  const [c1, c2] = await Promise.all([
    observer.observe([{ repo: "org/app", number: 1 }], { mode: "land-check" }),
    observer.observe([{ repo: "org/app", number: 1 }], { mode: "land-check" }),
  ]);
  assert.equal(calls, 1);
  assert.equal(c1.items[0]?.state, "open");
  assert.equal(c1.items[0].fetchedAtMs, 10);
  assert.equal(c2.items[0]?.state, "open");
  assert.equal(c2.items[0].fetchedAtMs, 10);

  // Sequential land-check at t=20 (inside freshTtlMs: 100) MUST bypass TTL and fetch live "merged".
  now = 20;
  const next = await observer.observe([{ repo: "org/app", number: 1 }], { mode: "land-check" });
  assert.equal(calls, 2);
  assert.equal(next.items[0]?.state, "merged");
  assert.equal(next.items[0].stale, false);
  assert.equal(next.items[0].fetchedAtMs, 20);
});

void test("TTL-reused response at same timestamp never reverts merged to open", async () => {
  const now = 10;
  let calls = 0;
  const fetchImpl: typeof fetch = (_url, init) => {
    calls++;
    const { numbers } = parseQueryNumbers(bodyText(init));
    return Promise.resolve(
      jsonResponse(repoBatchPayload(numbers, calls === 1 ? "OPEN" : "MERGED")),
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
  });
  await observer.observe(
    [
      { repo: "org/app", number: 1 },
      { repo: "org/app", number: 2 },
    ],
    { mode: "board" },
  );
  const land = await observer.observe([{ repo: "org/app", number: 1 }], { mode: "land-check" });
  assert.equal(land.items[0]?.state, "merged");
  const cursorAfterLand = land.cursor;

  const reused = await observer.observe(
    [
      { repo: "org/app", number: 1 },
      { repo: "org/app", number: 2 },
    ],
    { mode: "board" },
  );
  assert.equal(calls, 2);
  assert.equal(reused.items.find((i) => i.number === 1)?.stale, true);
  assert.equal(reused.envelopes.length, 0);
  assert.equal(observer.getCursor().cursor, cursorAfterLand);
  assert.equal(observer.cachedPullRequests("org/app").find((p) => p.number === 1)?.state, "merged");
});

void test("saturated semaphore still coalesces land-check->land-check and board->land-check", async () => {
  for (const firstMode of ["land-check", "board"] as const) {
    let calls = 0;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls++;
      entered.resolve();
      await gate.promise;
      const { numbers } = parseQueryNumbers(bodyText(init));
      return jsonResponse(repoBatchPayload(numbers, "OPEN"));
    };
    const observer = new BatchObserver({
      client: new ForgeClient({ fetchImpl }),
      maxConcurrency: 1,
      freshTtlMs: 0,
    });
    const first = observer.observe([{ repo: "org/app", number: 1 }], { mode: firstMode });
    await entered.promise;
    const second = observer.observe([{ repo: "org/app", number: 1 }], { mode: "land-check" });
    gate.resolve();
    await Promise.all([first, second]);
    assert.equal(calls, 1, `expected 1 call for ${firstMode} -> land-check`);
  }
});
