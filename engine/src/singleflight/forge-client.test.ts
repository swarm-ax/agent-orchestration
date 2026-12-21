import assert from "node:assert/strict";
import { mock, test } from "node:test";

import {
  BurstShaper,
  buildBatchGraphqlDocument,
  EtagCache,
  ForgeClient,
  type ForgeEtagEntry,
} from "./entry.ts";
import { ForgeAmbiguousWriteError, shouldRetryForgeFailure } from "./forge-client.ts";

const rest = {
  cacheKey: "scope:acme/widgets",
  path: "/repos/acme/widgets",
  repo: "acme/widgets",
  priority: "P1",
  ttlMs: 100,
} as const;
const preflight = { owner: "acme", repo: "widgets", number: 12, priority: "P0" } as const;
const token = "mock-secret";
const data = { repository: { pullRequest: { headRefOid: "abc" } } };
function cached(etag: string, fetchedAtMs: number): ForgeEtagEntry {
  const body = '{"id":12}';
  const cacheKey = rest.cacheKey;
  const expiresAtMs = fetchedAtMs + rest.ttlMs;
  return { cacheKey, etag, body, fetchedAtMs, expiresAtMs, updatedAtMs: fetchedAtMs };
}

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
  assert.equal(first.status, 200);
  assert.equal(first.fromCache, false);
  assert.equal(first.revalidated, false);
  assert.deepEqual(persisted, [cached('"v1"', 10)]);
});

void test("loads a stale validator and refreshes freshness on 304 without reading the response body", async () => {
  let now = 500;
  let loads = 0;
  const etagCache = new EtagCache({ nowMs: () => now });
  const persisted: ForgeEtagEntry[] = [];
  const client = new ForgeClient({
    etagCache,
    nowMs: () => now,
    loadEtag: (key) => {
      loads++;
      assert.equal(key, rest.cacheKey);
      return Promise.resolve(cached('"old"', 0));
    },
    persistEtag: (value) => {
      persisted.push(value);
      return Promise.resolve();
    },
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
  assert.deepEqual(persisted[1], cached('"new"', 900));
});

void test("backs off on REST and GraphQL rate limits without leaking credentials", async () => {
  const reset = "x-ratelimit-reset";
  const secondary = "secondary rate limit " + token;
  const primary = "API rate limit exceeded " + token;
  const remaining = "x-ratelimit-remaining";
  const errors = [{ type: "RATE_LIMITED", message: token }];
  const cases = [
    [new Response(token, { status: 429, headers: { "Retry-After": "9999" } }), 120_000],
    [new Response(token, { status: 403, headers: { "Retry-After": "2" } }), 2000],
    [new Response(secondary, { status: 403 }), 60_000],
    [new Response(primary, { status: 403, headers: { [remaining]: "0", [reset]: "5" } }), 4000],
    [Response.json({ data, errors }, { headers: { [reset]: "6" } }), 5000],
  ] as const;
  for (const [response, wait] of cases) {
    const nowMs = () => 1000;
    const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 8, nowMs });
    shaper.recordRateLimit(0);
    const fetchImpl = () => Promise.resolve(response);
    const client = new ForgeClient({ token, nowMs, shaper, fetchImpl });
    const request = response.ok ? client.preflightPullRequest(preflight) : client.getJson(rest);
    const message = response.ok
      ? "Forge GraphQL returned errors"
      : `Forge request failed with HTTP ${response.status}`;
    await assert.rejects(request, { message });
    assert.equal(shaper.stats().rate, 2);
    assert.equal(shaper.stats().retryAtMs, 1000 + wait);
  }
});

void test("unreadable persisted ETags fall back to unconditional REST reads", async () => {
  const loaders = [
    ...["", "{"].map((body) => () => ({ ...cached('"old"', 0), body })),
    () => Promise.reject(new Error("cache unavailable")),
  ];
  for (const loadEtag of loaders) {
    const fetchImpl: typeof fetch = (_url, init) => {
      assert.equal(new Headers(init?.headers).get("If-None-Match"), null);
      return Promise.resolve(Response.json(data, { headers: { ETag: '"healed"' } }));
    };
    const persistEtag = mock.fn<(entry: ForgeEtagEntry) => void>();
    const client = new ForgeClient({ loadEtag, fetchImpl, persistEtag });
    assert.deepEqual((await client.getJson(rest)).body, data);
    assert.equal(persistEtag.mock.calls[0]?.arguments[0].etag, '"healed"');
  }
});

void test("queues requests during shaper backoff and dispatches after the clock advances", async () => {
  let now = 1000;
  const nowMs = () => now;
  const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 8, nowMs });
  shaper.recordRateLimit(1);
  const fetchImpl = mock.fn(() => Promise.resolve(Response.json({})));
  const client = new ForgeClient({ nowMs, shaper, fetchImpl });
  const pending = client.getJson(rest);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(shaper.stats().pending, 1);
  assert.equal(fetchImpl.mock.callCount(), 0);
  now++;
  await pending;
  assert.equal(fetchImpl.mock.callCount(), 1);
});

void test("an abort drops a request queued behind backoff, so nothing is sent later", async () => {
  let now = 1000;
  const nowMs = () => now;
  const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 8, nowMs });
  shaper.recordRateLimit(1);
  const fetchImpl = mock.fn(() => Promise.resolve(Response.json({ data: {} })));
  const client = new ForgeClient({ nowMs, shaper, fetchImpl });
  const query = buildBatchGraphqlDocument("acme", "widgets", [1]);
  const abort = new AbortController();
  const read = (signal: AbortSignal) =>
    client.graphql({ repo: "acme/widgets", priority: "P2", query, signal });
  const queued = read(abort.signal);
  const kept = client.graphql({ repo: "acme/other", priority: "P2", query });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(shaper.stats().pending, 2);
  const reason = new Error("deadline");
  abort.abort(reason);
  await assert.rejects(queued, (error) => error === reason);
  assert.equal(shaper.stats().pending, 1, "the aborted request left the queue");
  await assert.rejects(read(abort.signal), (error) => error === reason, "aborted before admission");
  assert.equal(shaper.stats().pending, 1);
  now++;
  await kept;
  assert.equal(fetchImpl.mock.callCount(), 1, "only the request still wanted is sent");
  assert.equal(shaper.cancel({ repo: "acme/other", priority: "P2", value: () => {} }), false);
});

void test("an abort ends a shared GraphQL read only when its last waiter leaves", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const release: (() => void)[] = [];
  const fetchImpl = mock.fn((_url: URL | RequestInfo, init?: RequestInit) => {
    signals.push(init?.signal);
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        init?.signal?.addEventListener("abort", () => stream.error(new Error("aborted body")));
        release.push(() => {
          stream.enqueue(new TextEncoder().encode('{"data":{"ok":1}}'));
          stream.close();
        });
      },
    });
    return Promise.resolve(new Response(body, { headers: { "Content-Type": "application/json" } }));
  });
  const client = new ForgeClient({ fetchImpl });
  const query = buildBatchGraphqlDocument("acme", "widgets", [1]);
  const read = (signal?: AbortSignal) =>
    client.graphql({
      repo: "acme/widgets",
      priority: "P0",
      query,
      bypassTtl: true,
      ...(signal === undefined ? {} : { signal }),
    });
  const ticks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  const first = new AbortController();
  const cancelled = read(first.signal);
  const kept = read();
  await ticks();
  assert.equal(fetchImpl.mock.callCount(), 1, "one shared request");
  const reason = new Error("deadline");
  first.abort(reason);
  await assert.rejects(
    cancelled,
    (error) => error === reason,
    "the leaving caller keeps its reason",
  );
  assert.equal(signals[0]?.aborted, false, "a waiter without a signal keeps the read alive");
  release[0]?.();
  assert.deepEqual((await kept).data, { ok: 1 });
  // Counterexample: when every waiter leaves, the shared request is aborted.
  const [a, b] = [new AbortController(), new AbortController()];
  const both = [read(a.signal), read(b.signal)];
  await ticks();
  const shared = signals[1];
  assert.ok(shared instanceof AbortSignal);
  a.abort(new Error("a"));
  await ticks();
  assert.equal(shared.aborted, false);
  b.abort(new Error("b"));
  await ticks();
  assert.equal(shared.aborted, true, "the last waiter aborts the shared request");
  const results = await Promise.allSettled(both);
  assert.deepEqual(
    results.map((result) => result.status === "rejected" && (result.reason as Error).message),
    ["a", "b"],
  );
});

void test("cancelling the last queued request clears the backoff wake timer", async () => {
  const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 8 });
  shaper.recordRateLimit(30_000);
  const fetchImpl = mock.fn(() => Promise.resolve(Response.json({ data: {} })));
  const client = new ForgeClient({ shaper, fetchImpl });
  const query = buildBatchGraphqlDocument("acme", "widgets", [1]);
  const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
  const before = timers();
  const abort = new AbortController();
  const queued = client.graphql({
    repo: "acme/widgets",
    priority: "P2",
    query,
    signal: abort.signal,
  });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(timers(), before + 1, "the wake timer waits out retry-after");
  abort.abort(new Error("deadline"));
  await assert.rejects(queued);
  assert.equal(timers(), before, "no timer keeps the process alive");
  assert.equal(fetchImpl.mock.callCount(), 0);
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
      assert.equal(url.href, "http://127.0.0.1:8000/api/graphql");
      assert.equal(init?.method, "POST");
      assert.equal(new Headers(init.headers).get("Content-Type"), "application/json");
      assert.ok(typeof init.body === "string" && init.body.includes("pullRequest(number: 12)"));
      const response = responses.shift();
      assert.ok(response);
      return Promise.resolve(response);
    },
  });
  const load = () => client.preflightPullRequest(preflight);
  const result = await Promise.all([load(), load()]);
  assert.deepEqual(result, [data, data]);
  assert.equal(calls, 1);
  await assert.rejects(load(), { message: "Forge GraphQL returned errors" });
  await assert.rejects(load(), { message: "Invalid forge JSON response" });
});

void test("preflight preserves forge path prefixes", async () => {
  for (const prefix of ["", "/gh", "/gh/api/v3/"]) {
    const origin = "https://api.github.com";
    const suffix = prefix === "/gh/api/v3/" ? "/gh/api" : prefix;
    const fetchImpl: typeof fetch = (url) => {
      assert.ok(url instanceof URL);
      assert.equal(url.href, origin + suffix + "/graphql");
      return Promise.resolve(Response.json({ data }));
    };
    await new ForgeClient({ baseUrl: origin + prefix, fetchImpl }).preflightPullRequest(preflight);
  }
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

void test("write safety taxonomy retries read and idempotent requests with Retry-After", async () => {
  assert.equal(shouldRetryForgeFailure("read", { status: 503 }), true);
  assert.equal(shouldRetryForgeFailure("read", { transport: true }), true);
  assert.equal(shouldRetryForgeFailure("read", { rateLimited: true }), true);
  assert.equal(shouldRetryForgeFailure("read", { status: 404 }), false);
  assert.equal(shouldRetryForgeFailure("idempotent", { status: 502 }), true);
  assert.equal(shouldRetryForgeFailure("once", { status: 503 }), false);
  assert.equal(shouldRetryForgeFailure("once", { transport: true }), false);
  assert.equal(shouldRetryForgeFailure("once", { rateLimited: true }), false);

  const sleeps: number[] = [];
  let now = 1000;
  let readCalls = 0;
  const readClient = new ForgeClient({
    nowMs: () => now,
    sleepImpl: (ms) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    },
    fetchImpl: () => {
      readCalls++;
      if (readCalls === 1) {
        return Promise.resolve(
          new Response("limited", { status: 429, headers: { "Retry-After": "2" } }),
        );
      }
      if (readCalls === 2) {
        return Promise.reject(new Error("ECONNRESET"));
      }
      return Promise.resolve(Response.json({ ok: true }));
    },
  });
  const readResult = await readClient.requestJson<{ ok: boolean }>({
    method: "GET",
    path: "/repos/acme/widgets",
    repo: "acme/widgets",
    priority: "P1",
    safety: "read",
    maxAttempts: 3,
  });
  assert.deepEqual(readResult, { body: { ok: true }, status: 200, attempts: 3, safety: "read" });
  assert.equal(readCalls, 3);
  assert.equal(sleeps[0], 2000);
  assert.equal(sleeps[1], 200);

  let putCalls = 0;
  const putClient = new ForgeClient({
    sleepImpl: () => Promise.resolve(),
    fetchImpl: (_url, init) => {
      putCalls++;
      assert.equal(init?.method, "PUT");
      if (putCalls === 1) return Promise.resolve(new Response("err", { status: 502 }));
      return Promise.resolve(Response.json({ updated: true }));
    },
  });
  const putResult = await putClient.requestJson<{ updated: boolean }>({
    method: "PUT",
    path: "/repos/acme/widgets/issues/1/labels",
    repo: "acme/widgets",
    priority: "P1",
    safety: "idempotent",
    body: { labels: ["triaged"] },
  });
  assert.equal(putResult.attempts, 2);
  assert.equal(putCalls, 2);

  let neverCalled = 0;
  const rejectClient = new ForgeClient({
    fetchImpl: () => {
      neverCalled++;
      return assert.fail("unverified idempotent write must fail closed before fetch");
    },
  });
  for (const extra of [{}, { idempotencyKey: "idem-503" }]) {
    await assert.rejects(
      rejectClient.requestJson({
        method: "POST",
        path: "/repos/acme/widgets/issues",
        repo: "acme/widgets",
        priority: "P1",
        safety: "idempotent",
        ...extra,
      }),
      {
        message:
          'Forge POST on "/repos/acme/widgets/issues" cannot use safety "idempotent"; use "once" unless allowlisted',
      },
    );
  }
  await assert.rejects(
    rejectClient.requestJson({
      method: "PATCH",
      path: "/repos/acme/widgets/issues/1",
      repo: "acme/widgets",
      priority: "P1",
      safety: "idempotent",
    }),
    {
      message:
        'Forge PATCH on "/repos/acme/widgets/issues/1" cannot use safety "idempotent"; use "once" unless allowlisted',
    },
  );
  assert.equal(neverCalled, 0);

  const retry503Sleeps: number[] = [];
  let retry503Calls = 0;
  const retry503Client = new ForgeClient({
    nowMs: () => 1000,
    sleepImpl: (ms) => {
      retry503Sleeps.push(ms);
      return Promise.resolve();
    },
    fetchImpl: (_url, init) => {
      retry503Calls++;
      assert.equal(init?.method, "PUT");
      if (retry503Calls === 1) {
        return Promise.resolve(
          new Response("unavailable", { status: 503, headers: { "Retry-After": "30" } }),
        );
      }
      return Promise.resolve(Response.json({ updated: true }, { status: 200 }));
    },
  });
  const retry503Result = await retry503Client.requestJson<{ updated: boolean }>({
    method: "PUT",
    path: "/repos/acme/widgets/issues/1/labels",
    repo: "acme/widgets",
    priority: "P1",
    safety: "idempotent",
    body: { labels: ["triaged"] },
  });
  assert.equal(retry503Calls, 2);
  assert.equal(retry503Result.status, 200);
  assert.deepEqual(retry503Sleeps, [30_000]);
});

void test("write safety taxonomy never retries once-only writes on ambiguous failure", async () => {
  let transportCalls = 0;
  const transportClient = new ForgeClient({
    sleepImpl: () => assert.fail("once write must never sleep to retry"),
    fetchImpl: () => {
      transportCalls++;
      return Promise.reject(new Error("socket hang up after sending " + token));
    },
  });
  await assert.rejects(
    transportClient.requestJson({
      method: "POST",
      path: "/repos/acme/widgets/issues/1/comments",
      repo: "acme/widgets",
      priority: "P0",
      safety: "once",
      body: { body: "hello" },
      maxAttempts: 5,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ForgeAmbiguousWriteError);
      assert.equal(error.safety, "once");
      assert.equal(error.ambiguous, true);
      assert.equal(error.status, undefined);
      assert.ok(error.message.includes("verify remote state before retrying"));
      assert.ok(!error.message.includes(token));
      return true;
    },
  );
  assert.equal(transportCalls, 1);

  for (const status of [502, 503, 507]) {
    let serverCalls = 0;
    let appliedWrites = 0;
    const serverClient = new ForgeClient({
      sleepImpl: () => assert.fail("once write must never sleep to retry"),
      fetchImpl: () => {
        serverCalls++;
        appliedWrites++;
        return Promise.resolve(new Response("server error", { status }));
      },
    });
    await assert.rejects(
      serverClient.requestJson({
        method: "POST",
        path: "/repos/acme/widgets/issues",
        repo: "acme/widgets",
        priority: "P0",
        safety: "once",
        body: { title: "Create once" },
        maxAttempts: 5,
      }),
      (error: unknown) => {
        assert.ok(error instanceof ForgeAmbiguousWriteError);
        assert.equal(error.ambiguous, true);
        assert.equal(error.status, status);
        assert.ok(error.message.includes("verify remote state before retrying"));
        return true;
      },
    );
    assert.equal(serverCalls, 1);
    assert.equal(appliedWrites, 1);
  }

  let bodyErrCalls = 0;
  const bodyErrClient = new ForgeClient({
    sleepImpl: () => assert.fail("once write must never sleep to retry"),
    fetchImpl: () => {
      bodyErrCalls++;
      return Promise.resolve(new Response('{"partial":', { status: 201 }));
    },
  });
  await assert.rejects(
    bodyErrClient.requestJson({
      method: "POST",
      path: "/repos/acme/widgets/issues",
      repo: "acme/widgets",
      priority: "P0",
      safety: "once",
      body: { title: "Interrupted 201 body" },
      maxAttempts: 5,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ForgeAmbiguousWriteError);
      assert.equal(error.ambiguous, true);
      assert.equal(error.status, 201);
      assert.ok(error.message.includes("verify remote state before retrying"));
      return true;
    },
  );
  assert.equal(bodyErrCalls, 1);

  let clientErrCalls = 0;
  const clientErrClient = new ForgeClient({
    fetchImpl: () => {
      clientErrCalls++;
      return Promise.resolve(new Response("unprocessable", { status: 422 }));
    },
  });
  await assert.rejects(
    clientErrClient.requestJson({
      method: "POST",
      path: "/repos/acme/widgets/issues",
      repo: "acme/widgets",
      priority: "P0",
      safety: "once",
    }),
    { message: "Forge request failed with HTTP 422" },
  );
  assert.equal(clientErrCalls, 1);
});
