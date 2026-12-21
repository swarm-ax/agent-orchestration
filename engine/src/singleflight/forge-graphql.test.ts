import assert from "node:assert/strict";
import test from "node:test";

import {
  buildBatchGraphqlDocument,
  EtagCache,
  ForgeClient,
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
