import assert from "node:assert/strict";
import test from "node:test";

import {
  buildBatchGraphqlDocument,
  BurstShaper,
  EtagCache,
  ForgeClient,
  Singleflight,
  type ReadOnlyGraphqlQuery,
} from "./entry.ts";

void test("graphql rejects invalid 304 without mutating etag cache and validates per concurrent caller", async () => {
  let now = 10;
  let calls = 0;
  const etagCache = new EtagCache({ nowMs: () => now });
  const doc = buildBatchGraphqlDocument("acme", "widgets", [1]);
  etagCache.applyResponse("gql:304", 200, { etag: '"old"' }, { repository: {} });
  const client304 = new ForgeClient({
    etagCache,
    nowMs: () => now,
    fetchImpl: () => {
      calls++;
      return Promise.resolve(new Response(null, { status: 304, headers: { etag: '"new"' } }));
    },
  });
  now = 20;
  await assert.rejects(
    () =>
      client304.graphql({
        repo: "acme/widgets",
        priority: "P0",
        query: doc,
        cacheKey: "gql:304",
        validate: () => {
          throw new Error("missing alias");
        },
      }),
    { message: "missing alias" },
  );
  assert.deepEqual(etagCache.metadata("gql:304"), { etag: '"old"', validatedAtMs: 10 });
  assert.equal(etagCache.stats().hits304, 0);
  assert.equal(calls, 1);

  // Two concurrent callers share one HTTP fetch, yet EACH runs its own validator.
  let validatorACount = 0;
  let validatorBCount = 0;
  let sharedCalls = 0;
  const sharedClient = new ForgeClient({
    fetchImpl: () => {
      sharedCalls++;
      return Promise.resolve(Response.json({ data: { repository: {} } }));
    },
  });
  const [resA, resB] = await Promise.allSettled([
    sharedClient.graphql({
      repo: "acme/widgets",
      priority: "P0",
      query: doc,
      cacheKey: "gql:shared",
      validate: (payload) => {
        validatorACount++;
        return payload;
      },
    }),
    sharedClient.graphql({
      repo: "acme/widgets",
      priority: "P0",
      query: doc,
      cacheKey: "gql:shared",
      validate: () => {
        validatorBCount++;
        throw new Error("strict validator rejected");
      },
    }),
  ]);
  assert.equal(sharedCalls, 1);
  assert.equal(validatorACount, 1);
  assert.equal(validatorBCount, 1);
  assert.equal(resA.status, "fulfilled");
  assert.equal(resB.status, "rejected");
});

void test("graphql accepts only client-constructed query documents and validates before saving ETag", async () => {
  let calls = 0;
  let mode: "empty" | "valid-200" | "304" = "empty";
  const seenIfNoneMatch: (string | null)[] = [];
  const client = new ForgeClient({
    fetchImpl: (_url, init) => {
      calls++;
      seenIfNoneMatch.push(new Headers(init?.headers).get("If-None-Match"));
      if (mode === "empty")
        return Promise.resolve(Response.json({}, { headers: { etag: '"e1"' } }));
      if (mode === "valid-200") {
        return Promise.resolve(
          Response.json({ data: { repository: { r1: null } } }, { headers: { etag: '"e2"' } }),
        );
      }
      return Promise.resolve(new Response(null, { status: 304 }));
    },
  });
  const forged = [
    "mutation { createIssue(input: {}) { issue { id } } }",
    "subscription { issueCreated { id } }",
    { query: "query { viewer { login } }" },
    null,
    undefined,
  ];
  for (const query of forged) {
    await assert.rejects(
      () =>
        client.graphql({
          repo: "acme/widgets",
          priority: "P1",
          query: query as unknown as ReadOnlyGraphqlQuery,
        }),
      { message: "Forge GraphQL only accepts client-constructed read-only query documents" },
    );
  }
  assert.equal(calls, 0);

  const doc = buildBatchGraphqlDocument("acme", "widgets", [1]);
  await assert.rejects(
    () =>
      client.graphql({
        repo: "acme/widgets",
        priority: "P1",
        query: doc,
        cacheKey: "gql:test",
      }),
    { message: "Invalid forge GraphQL response: missing data" },
  );
  assert.equal(seenIfNoneMatch[0], null);

  mode = "valid-200";
  const ok = await client.graphql({
    repo: "acme/widgets",
    priority: "P1",
    query: doc,
    cacheKey: "gql:test",
  });
  assert.equal(ok.status, 200);
  assert.equal(seenIfNoneMatch[1], null);

  mode = "304";
  await assert.rejects(
    () =>
      client.graphql({
        repo: "acme/widgets",
        priority: "P1",
        query: doc,
        cacheKey: "gql:test",
        validate: () => {
          throw new Error("cached body invalid");
        },
      }),
    { message: "cached body invalid" },
  );
  assert.equal(seenIfNoneMatch[2], '"e2"');
});

void test("co-flight graphql validation defers ETag commit until all callers validate cleanly", async () => {
  const doc = buildBatchGraphqlDocument("acme", "widgets", [1]);

  // 1. Concurrent HTTP 200: permissive #1 + strict #2 -> cache MUST NOT store "new".
  let calls200 = 0;
  const cache200 = new EtagCache({ nowMs: () => 20 });
  const client200 = new ForgeClient({
    etagCache: cache200,
    nowMs: () => 20,
    fetchImpl: () => {
      calls200++;
      return Promise.resolve(
        Response.json({ data: { repository: {} } }, { headers: { etag: '"new"' } }),
      );
    },
  });
  const [ok200, bad200] = await Promise.allSettled([
    client200.graphql({
      repo: "acme/widgets",
      priority: "P0",
      query: doc,
      cacheKey: "gql:coflight-200",
      validate: (payload) => payload,
    }),
    client200.graphql({
      repo: "acme/widgets",
      priority: "P0",
      query: doc,
      cacheKey: "gql:coflight-200",
      validate: () => {
        throw new Error("missing r1");
      },
    }),
  ]);
  assert.equal(calls200, 1);
  assert.equal(ok200.status, "fulfilled");
  assert.equal(bad200.status, "rejected");
  assert.equal(cache200.metadata("gql:coflight-200"), undefined);

  // 2. Concurrent HTTP 304: permissive #1 + strict #2 -> cached "old" stays untouched.
  let now = 10;
  let calls304 = 0;
  const cache304 = new EtagCache({ nowMs: () => now });
  cache304.applyResponse("gql:coflight-304", 200, { etag: '"old"' }, { repository: {} });
  now = 20;
  const client304 = new ForgeClient({
    etagCache: cache304,
    nowMs: () => now,
    fetchImpl: () => {
      calls304++;
      return Promise.resolve(new Response(null, { status: 304, headers: { etag: '"new"' } }));
    },
  });
  const [ok304, bad304] = await Promise.allSettled([
    client304.graphql({
      repo: "acme/widgets",
      priority: "P0",
      query: doc,
      cacheKey: "gql:coflight-304",
      validate: (payload) => payload,
    }),
    client304.graphql({
      repo: "acme/widgets",
      priority: "P0",
      query: doc,
      cacheKey: "gql:coflight-304",
      validate: () => {
        throw new Error("missing r1");
      },
    }),
  ]);
  assert.equal(calls304, 1);
  assert.equal(ok304.status, "fulfilled");
  assert.equal(bad304.status, "rejected");
  assert.deepEqual(cache304.metadata("gql:coflight-304"), { etag: '"old"', validatedAtMs: 10 });
  assert.equal(cache304.stats().hits304, 0);

  // 3. Concurrent HTTP 200 where BOTH callers pass -> cache stores "ok" once.
  let callsBoth = 0;
  const cacheBoth = new EtagCache({ nowMs: () => 30 });
  const clientBoth = new ForgeClient({
    etagCache: cacheBoth,
    nowMs: () => 30,
    fetchImpl: () => {
      callsBoth++;
      return Promise.resolve(
        Response.json({ data: { repository: { r1: null } } }, { headers: { etag: '"ok"' } }),
      );
    },
  });
  const [bothA, bothB] = await Promise.all([
    clientBoth.graphql({
      repo: "acme/widgets",
      priority: "P0",
      query: doc,
      cacheKey: "gql:both",
      validate: (payload) => payload,
    }),
    clientBoth.graphql({
      repo: "acme/widgets",
      priority: "P0",
      query: doc,
      cacheKey: "gql:both",
      validate: (payload) => payload,
    }),
  ]);
  assert.equal(callsBoth, 1);
  assert.equal(bothA.status, 200);
  assert.equal(bothB.status, 200);
  assert.deepEqual(cacheBoth.metadata("gql:both"), { etag: '"ok"', validatedAtMs: 30 });
  assert.equal(cacheBoth.stats().misses200, 1);
});

void test("TTL cache hit does not double-apply ETag or advance validatedAtMs", async () => {
  let now = 10;
  let calls = 0;
  const etagCache = new EtagCache({ nowMs: () => now });
  const client = new ForgeClient({
    etagCache,
    nowMs: () => now,
    singleflight: new Singleflight({ freshTtlMs: 100, nowMs: () => now }),
    fetchImpl: () => {
      calls++;
      return Promise.resolve(
        Response.json({ data: { repository: { r1: null } } }, { headers: { etag: '"v1"' } }),
      );
    },
  });
  const doc = buildBatchGraphqlDocument("acme", "widgets", [1]);
  await client.graphql({ repo: "acme/widgets", priority: "P0", query: doc, cacheKey: "gql:ttl" });
  now = 20;
  await client.graphql({ repo: "acme/widgets", priority: "P0", query: doc, cacheKey: "gql:ttl" });
  assert.equal(calls, 1);
  assert.deepEqual(etagCache.metadata("gql:ttl"), { etag: '"v1"', validatedAtMs: 10 });
  assert.equal(etagCache.stats().misses200, 1);
});

void test("re-entrant query inside rejecting validator gets its own flight and persists ETag", async () => {
  let calls = 0;
  let nested: Promise<unknown> | undefined;
  const etagCache = new EtagCache({ nowMs: () => 50 });
  const client = new ForgeClient({
    etagCache,
    nowMs: () => 50,
    fetchImpl: () => {
      calls++;
      const tag = calls === 1 ? '"first"' : '"second"';
      return Promise.resolve(
        Response.json({ data: { repository: { r1: null } } }, { headers: { etag: tag } }),
      );
    },
  });
  const doc = buildBatchGraphqlDocument("acme", "widgets", [1]);
  await assert.rejects(
    () =>
      client.graphql({
        repo: "acme/widgets",
        priority: "P0",
        query: doc,
        cacheKey: "gql:reentrant",
        validate: () => {
          nested = client.graphql({
            repo: "acme/widgets",
            priority: "P0",
            query: doc,
            cacheKey: "gql:reentrant",
          });
          throw new Error("outer rejected");
        },
      }),
    { message: "outer rejected" },
  );
  await nested;
  assert.equal(calls, 2);
  assert.deepEqual(etagCache.metadata("gql:reentrant"), { etag: '"second"', validatedAtMs: 50 });
  assert.equal(etagCache.stats().misses200, 1);
});

void test('empty cacheKey "" stays distinct from omitted cacheKey undefined', async () => {
  let calls = 0;
  const etagCache = new EtagCache({ nowMs: () => 40 });
  const client = new ForgeClient({
    etagCache,
    nowMs: () => 40,
    fetchImpl: () => {
      calls++;
      const tag = calls === 1 ? '"empty-key"' : '"no-key"';
      return Promise.resolve(
        Response.json({ data: { repository: { r1: null } } }, { headers: { etag: tag } }),
      );
    },
  });
  const doc = buildBatchGraphqlDocument("acme", "widgets", [1]);
  const [withEmpty, withoutKey] = await Promise.all([
    client.graphql({ repo: "acme/widgets", priority: "P0", query: doc, cacheKey: "" }),
    client.graphql({ repo: "acme/widgets", priority: "P0", query: doc }),
  ]);
  assert.equal(calls, 2);
  assert.equal(withEmpty.status, 200);
  assert.equal(withoutKey.status, 200);
  assert.deepEqual(etagCache.metadata(""), { etag: '"empty-key"', validatedAtMs: 40 });
});

void test("late caller joining settled fetch before singleflight cleanup shares validation group", async () => {
  let calls = 0;
  const enteredJson = Promise.withResolvers<void>();
  const bodyReady = Promise.withResolvers<void>();
  const etagCache = new EtagCache({ nowMs: () => 10 });
  const client = new ForgeClient({
    etagCache,
    nowMs: () => 10,
    fetchImpl: () => {
      calls++;
      const response = new Response(null, { status: 200, headers: { etag: '"race"' } });
      response.json = async () => {
        enteredJson.resolve();
        await bodyReady.promise;
        return { data: { repository: {} } };
      };
      return Promise.resolve(response);
    },
  });
  const doc = buildBatchGraphqlDocument("acme", "widgets", [1]);
  const first = client.graphql({
    repo: "acme/widgets",
    priority: "P0",
    query: doc,
    cacheKey: "gql:race",
    validate: () => {
      throw new Error("rejected");
    },
  });
  await enteredJson.promise;
  bodyReady.resolve();
  // Yield between fetch settlement and Singleflight.#inflight cleanup.
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const second = client.graphql({
    repo: "acme/widgets",
    priority: "P0",
    query: doc,
    cacheKey: "gql:race",
    validate: (payload) => payload,
  });
  const [res1, res2] = await Promise.allSettled([first, second]);
  assert.equal(calls, 1);
  assert.equal(res1.status, "rejected");
  assert.equal(res2.status, "fulfilled");
  assert.equal(etagCache.metadata("gql:race"), undefined);
  assert.equal(etagCache.stats().misses200, 0);
});

void test("TTL cache hit preserves pending validation group and permanent rejection", async () => {
  let calls = 0;
  const enteredJson = Promise.withResolvers<void>();
  const bodyReady = Promise.withResolvers<void>();
  const etagCache = new EtagCache({ nowMs: () => 10 });
  const client = new ForgeClient({
    etagCache,
    nowMs: () => 10,
    singleflight: new Singleflight({ freshTtlMs: 100, nowMs: () => 10 }),
    fetchImpl: () => {
      calls++;
      const response = new Response(null, { status: 200, headers: { etag: '"ttl-race"' } });
      response.json = async () => {
        enteredJson.resolve();
        await bodyReady.promise;
        return { data: { repository: {} } };
      };
      return Promise.resolve(response);
    },
  });
  const doc = buildBatchGraphqlDocument("acme", "widgets", [1]);
  const first = client.graphql({
    repo: "acme/widgets",
    priority: "P0",
    query: doc,
    cacheKey: "gql:ttl-race",
    validate: () => {
      throw new Error("rejected");
    },
  });
  await enteredJson.promise;
  bodyReady.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const second = client.graphql({
    repo: "acme/widgets",
    priority: "P0",
    query: doc,
    cacheKey: "gql:ttl-race",
    validate: (payload) => payload,
  });
  const [res1, res2] = await Promise.allSettled([first, second]);
  assert.equal(calls, 1);
  assert.equal(res1.status, "rejected");
  assert.equal(res2.status, "fulfilled");
  assert.equal(etagCache.metadata("gql:ttl-race"), undefined);
  assert.equal(etagCache.stats().misses200, 0);

  // Subsequent call after rejection re-fetches because the rejected entry was evicted from TTL.
  const third = await client.graphql({
    repo: "acme/widgets",
    priority: "P0",
    query: doc,
    cacheKey: "gql:ttl-race",
    validate: (payload) => payload,
  });
  assert.equal(calls, 2);
  assert.equal(third.status, 200);
  assert.deepEqual(etagCache.metadata("gql:ttl-race"), { etag: '"ttl-race"', validatedAtMs: 10 });
  assert.equal(etagCache.stats().misses200, 1);
});

void test("async thenable validator is rejected without persisting ETag", async () => {
  for (const freshTtlMs of [0, 100]) {
    let calls = 0;
    const gate = Promise.withResolvers<void>();
    const etagCache = new EtagCache({ nowMs: () => 10 });
    const client = new ForgeClient({
      etagCache,
      nowMs: () => 10,
      singleflight: new Singleflight({ freshTtlMs, nowMs: () => 10 }),
      fetchImpl: () => {
        calls++;
        return Promise.resolve(
          Response.json({ data: { repository: { r1: null } } }, { headers: { etag: '"first"' } }),
        );
      },
    });
    const doc = buildBatchGraphqlDocument("acme", "widgets", [1]);
    await assert.rejects(
      () =>
        client.graphql({
          repo: "acme/widgets",
          priority: "P0",
          query: doc,
          cacheKey: "gql:async",
          validate: async () => {
            await gate.promise;
            throw new Error("async boom");
          },
        }),
      TypeError,
    );
    gate.reject(new Error("async boom"));
    assert.equal(calls, 1);
    assert.equal(etagCache.metadata("gql:async"), undefined);
    assert.equal(etagCache.stats().misses200, 0);
  }
});

void test("preflightPullRequest invalid response is evicted from Singleflight TTL and does not bump shaper rate", async () => {
  let calls = 0;
  const now = 10;
  const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 16, nowMs: () => now });
  // Trigger one backoff so rate starts below maxRate (at 8) and any bogus recordSuccess() bumps it.
  shaper.recordRateLimit(0);
  const initialRate = shaper.stats().rate;
  assert.equal(initialRate, 8);

  const client = new ForgeClient({
    shaper,
    nowMs: () => now,
    singleflight: new Singleflight({ freshTtlMs: 100, nowMs: () => now }),
    fetchImpl: () => {
      calls++;
      if (calls === 1) {
        return Promise.resolve(Response.json({ data: { repository: { pullRequest: null } } }));
      }
      return Promise.resolve(
        Response.json({ data: { repository: { pullRequest: { headRefOid: "ok-sha" } } } }),
      );
    },
  });

  await assert.rejects(
    () =>
      client.preflightPullRequest({ owner: "acme", repo: "widgets", number: 1, priority: "P0" }),
    { message: "Invalid forge GraphQL preflight response" },
  );
  assert.equal(calls, 1);
  assert.equal(shaper.stats().rate, initialRate);

  const ok = await client.preflightPullRequest({
    owner: "acme",
    repo: "widgets",
    number: 1,
    priority: "P0",
  });
  assert.equal(calls, 2);
  assert.deepEqual(ok, { repository: { pullRequest: { headRefOid: "ok-sha" } } });
});
