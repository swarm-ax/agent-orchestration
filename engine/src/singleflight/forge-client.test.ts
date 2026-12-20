import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BurstShaper,
  EtagCache,
  ForgeClient,
  type ForgeEtagEntry,
  type ForgeJsonRequest,
} from "./entry.ts";

const rest = {
  cacheKey: "scope:acme/widgets",
  path: "/repos/acme/widgets",
  repo: "acme/widgets",
  priority: "P1",
  ttlMs: 100,
} satisfies ForgeJsonRequest;
const preflight = { owner: "acme", repo: "widgets", number: 12, priority: "P0" } as const;
const token = "mock-secret";
const data = { repository: { pullRequest: { headRefOid: "abc" } } };

void test("coalesces duplicate REST requests and persists a 200 validator", async () => {
  let calls = 0;
  const persisted: ForgeEtagEntry[] = [];
  const client = new ForgeClient({
    nowMs: () => 10,
    token,
    fetchImpl: (url, init) => {
      calls++;
      assert.ok(url instanceof URL);
      assert.equal(url.href, "https://api.github.com/repos/acme/widgets");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer " + token);
      assert.equal(init?.redirect, "error");
      return Promise.resolve(Response.json({ id: 12 }, { headers: { ETag: '"v1"' } }));
    },
    persistEtag: (entry) => {
      persisted.push(entry);
    },
  });

  const [first, second] = await Promise.all([client.getJson(rest), client.getJson(rest)]);
  assert.equal(calls, 1);
  assert.equal(first, second);
  assert.deepEqual(first, {
    body: { id: 12 },
    status: 200,
    fromCache: false,
    revalidated: false,
    fetchedAtMs: 10,
    expiresAtMs: 110,
  });
  assert.deepEqual(persisted, [
    {
      cacheKey: rest.cacheKey,
      etag: '"v1"',
      body: '{"id":12}',
      fetchedAtMs: 10,
      expiresAtMs: 110,
      updatedAtMs: 10,
    },
  ]);
});

void test("loads a stale validator and refreshes freshness on 304 without reading the response body", async () => {
  let now = 500;
  let loads = 0;
  const etagCache = new EtagCache({ nowMs: () => now });
  const persisted: ForgeEtagEntry[] = [];
  const entry = {
    cacheKey: rest.cacheKey,
    etag: '"old"',
    body: '{"id":12}',
    fetchedAtMs: 0,
    expiresAtMs: 100,
    updatedAtMs: 0,
  };
  const client = new ForgeClient({
    etagCache,
    nowMs: () => now,
    loadEtag: (key) => {
      loads++;
      assert.equal(key, rest.cacheKey);
      return Promise.resolve(entry);
    },
    persistEtag: (value) =>
      Promise.resolve().then(() => {
        persisted.push(value);
      }),
    fetchImpl: (_url, init) => {
      const first = now === 500;
      assert.equal(new Headers(init?.headers).get("If-None-Match"), first ? '"old"' : '"new"');
      const response = new Response(null, { status: 304, headers: { ETag: '"new"' } });
      response.json = () => assert.fail("304 response body was read");
      return Promise.resolve(response);
    },
  });
  const result = await client.getJson(rest);
  assert.deepEqual(result, {
    body: { id: 12 },
    status: 304,
    fromCache: true,
    revalidated: true,
    fetchedAtMs: 500,
    expiresAtMs: 600,
  });
  now = 900;
  const again = await client.getJson(rest);
  assert.equal(again.body, result.body);
  assert.equal(again.expiresAtMs, 1000);
  assert.equal(loads, 1);
  assert.deepEqual(etagCache.metadata(rest.cacheKey), { etag: '"new"', validatedAtMs: 900 });
  assert.deepEqual(persisted[1], {
    ...entry,
    etag: '"new"',
    fetchedAtMs: 900,
    expiresAtMs: 1000,
    updatedAtMs: 900,
  });
});

void test("reports bounded Retry-After and secondary 403 to the shaper without leaking credentials", async () => {
  const cases = [
    { status: 429, headers: new Headers({ "Retry-After": "9999" }), retryMs: 120_000 },
    { status: 403, headers: new Headers({ "Retry-After": "2" }), retryMs: 2000 },
    { status: 403, headers: new Headers(), retryMs: 60_000 },
  ];
  for (const { status, headers, retryMs } of cases) {
    const nowMs = () => 1000;
    const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 8, nowMs });
    const client = new ForgeClient({
      token,
      nowMs,
      shaper,
      fetchImpl: () =>
        Promise.resolve(new Response("secondary rate limit " + token, { status, headers })),
    });
    const request = status === 429 ? client.getJson(rest) : client.preflightPullRequest(preflight);
    await assert.rejects(request, { message: "Forge request failed with HTTP " + status });
    assert.equal(shaper.stats().rate, 4);
    assert.equal(shaper.stats().retryAtMs, 1000 + retryMs);
  }
});

void test("queues requests during shaper backoff and dispatches after the clock advances", async () => {
  let now = 1000;
  const nowMs = () => now;
  const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 8, nowMs });
  shaper.recordRateLimit(1);
  let calls = 0;
  const client = new ForgeClient({
    nowMs,
    shaper,
    fetchImpl: () => {
      calls++;
      return Promise.resolve(Response.json({}));
    },
  });
  const pending = client.getJson(rest);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(shaper.stats().pending, 1);
  assert.equal(calls, 0);
  now++;
  await pending;
  assert.equal(calls, 1);
});

void test("preflight coalesces to one GraphQL POST and rejects partial data or malformed JSON", async () => {
  let calls = 0;
  const responses = [
    Response.json({ data }),
    Response.json({ data, errors: [{ message: token }] }),
    new Response(token),
  ];
  const client = new ForgeClient({
    token,
    baseUrl: "http://127.0.0.1:8000/api/v3",
    fetchImpl: (url, init) => {
      calls++;
      assert.ok(url instanceof URL);
      assert.equal(url.href, "http://127.0.0.1:8000/graphql");
      assert.equal(init?.method, "POST");
      assert.equal(new Headers(init.headers).get("Content-Type"), "application/json");
      assert.ok(typeof init.body === "string" && init.body.includes("pullRequest(number: 12)"));
      const response = responses.shift();
      assert.ok(response);
      return Promise.resolve(response);
    },
  });
  const result = await Promise.all([
    client.preflightPullRequest(preflight),
    client.preflightPullRequest(preflight),
  ]);
  assert.deepEqual(result, [data, data]);
  assert.equal(calls, 1);
  await assert.rejects(client.preflightPullRequest(preflight), {
    message: "Forge GraphQL returned errors",
  });
  await assert.rejects(client.preflightPullRequest(preflight), {
    message: "Invalid forge JSON response",
  });
});

void test("rejects external paths, traversal and unsafe base URLs before fetch", async () => {
  const fetchImpl = () => assert.fail("invalid URL reached fetch");
  const client = new ForgeClient({ fetchImpl });
  const paths = [
    "https://example.com/" + token,
    "//evil.com",
    " /repos",
    "/a/../b",
    "/a/%2e%2E/b",
    "/a/%252e%252e",
    "/a%2fb",
    "/\\evil.com",
  ];
  for (const path of paths) {
    await assert.rejects(client.getJson({ ...rest, path }), { message: "Invalid forge REST path" });
  }
  assert.throws(() => new ForgeClient({ fetchImpl, baseUrl: "http://127.evil.com" }), {
    message: "Forge base URL must use HTTPS or loopback HTTP",
  });
  assert.throws(
    () => new ForgeClient({ fetchImpl, baseUrl: "https://user:" + token + "@example.com" }),
    {
      message: "Invalid forge base URL",
    },
  );
});

void test("sanitizes thrown transport errors", async () => {
  const client = new ForgeClient({
    token,
    fetchImpl: () => Promise.reject(new Error("Bearer " + token)),
  });
  await assert.rejects(client.getJson(rest), { message: "Forge request failed" });
});
