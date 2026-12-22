import { BurstShaper, type Priority, type ShaperTask } from "./burst-shaper.ts";
import { EtagCache } from "./etag-cache.ts";
import {
  buildPreflightGraphqlDocument,
  ForgeAmbiguousWriteError,
  ForgeRateLimitError,
  graphqlEndpoint,
  hasGraphqlErrors,
  hasGraphqlRateLimitError,
  isAmbiguousStatus,
  isRateLimitedStatus,
  isReadOnlyGraphqlQuery,
  isRecord,
  isRetryableStatus,
  isSecondaryRateLimit,
  isThenable,
  parseBaseUrl,
  readJson,
  readSafeBody,
  resolveRestPath,
  retryDelay,
  sanitized,
  shouldRetryForgeFailure,
  validateSafetyClass,
  type ForgeGraphqlRequest,
  type ForgeGraphqlResponse,
  type ForgeSafeRequest,
  type ForgeSafeResponse,
  type ForgeSafetyClass,
  type GqlFlight,
  type GqlRaw,
  type ReadOnlyGraphqlQuery,
  type SafeAttempt,
} from "./forge-graphql.ts";
import { abortReason, onAbort, Singleflight, type Flight } from "./singleflight.ts";
export {
  ForgeAmbiguousWriteError,
  ForgeRateLimitError,
  shouldRetryForgeFailure,
  type ForgeGraphqlRequest,
  type ForgeGraphqlResponse,
  type ForgeSafeRequest,
  type ForgeSafeResponse,
  type ForgeSafetyClass,
  type ReadOnlyGraphqlQuery,
};
export type ForgeEtagEntry = {
  cacheKey: string;
  etag: string;
  body: string;
  fetchedAtMs: number;
  expiresAtMs: number | null;
  updatedAtMs: number;
};
export type ForgeClientOptions = {
  fetchImpl?: typeof fetch;
  token?: string;
  baseUrl?: string;
  singleflight?: Singleflight<unknown>;
  etagCache?: EtagCache;
  shaper?: BurstShaper<ShaperTask>;
  nowMs?: () => number;
  sleepImpl?: (ms: number) => Promise<void>;
  loadEtag?: (key: string) => ForgeEtagEntry | undefined | Promise<ForgeEtagEntry | undefined>;
  persistEtag?: (entry: ForgeEtagEntry) => void | Promise<void>;
};
type PriorityScope = { repo: string; priority: Priority };
export type ForgeJsonRequest = PriorityScope & {
  /** Identifies the URL, representation, and authorization scope in shared caches. */
  cacheKey: string;
  path: string;
  ttlMs: number;
};
export type ForgeJsonResponse<T> = {
  body: T;
  fetchedAtMs: number;
  expiresAtMs: number;
  status: 200 | 304;
  fromCache: boolean;
  revalidated: boolean;
};
export type ForgePreflightRequest = { owner: string; number: number } & PriorityScope;
export type ForgePreflightData = { repository: { pullRequest: Record<string, unknown> } };
let clientId = 0;
/** Numbers GraphQL reads in the order they are sent, across clients: the order of observations. */
let gqlSeq = 0;
/** One wake timer per request queue, shared by every client that drains it (R3-4). */
const wakes = new WeakMap<BurstShaper<ShaperTask>, ReturnType<typeof setTimeout>>();
const record = (value: unknown) => (isRecord(value) ? value : undefined);
export class ForgeClient {
  readonly #options: ForgeClientOptions;
  readonly #baseUrl: string;
  readonly #nowMs: () => number;
  readonly #singleflight: Singleflight<unknown>;
  readonly #etagCache: EtagCache;
  readonly #shaper: BurstShaper<ShaperTask>;
  readonly #clientId = clientId++;
  readonly #gqlFlights = new WeakMap<Promise<unknown>, GqlFlight>();

  constructor(options: ForgeClientOptions = {}) {
    this.#options = options;
    this.#baseUrl = parseBaseUrl(options.baseUrl ?? "https://api.github.com");
    this.#nowMs = options.nowMs ?? Date.now;
    this.#singleflight = options.singleflight ?? new Singleflight();
    this.#etagCache = options.etagCache ?? new EtagCache({ nowMs: this.#nowMs });
    const defaults = { capacity: 8, maxRate: 8, nowMs: this.#nowMs };
    this.#shaper = options.shaper ?? new BurstShaper(defaults);
  }
  async getJson<T>(request: ForgeJsonRequest): Promise<ForgeJsonResponse<T>> {
    const url = resolveRestPath(this.#baseUrl, request.path);
    if (!Number.isSafeInteger(request.ttlMs) || request.ttlMs < 0) {
      throw new Error("Forge REST TTL must be a nonnegative safe integer");
    }
    const key = JSON.stringify([this.#clientId, "GET", request.cacheKey, url.href, request.ttlMs]);
    const result = await this.#singleflight.run(key, () => this.#getJson(url, request));
    return result as ForgeJsonResponse<T>;
  }
  async graphql<T>(request: ForgeGraphqlRequest<T>): Promise<ForgeGraphqlResponse<T>> {
    const { repo, priority, query, variables, cacheKey, validate, signal } = request;
    if (signal?.aborted === true) throw abortReason(signal);
    if (!isReadOnlyGraphqlQuery(query)) {
      throw new Error("Forge GraphQL only accepts client-constructed read-only query documents");
    }
    const payload = JSON.stringify(
      variables === undefined ? { query: query.query } : { query: query.query, variables },
    );
    const keyTag = cacheKey === undefined ? "none" : "k:" + cacheKey;
    const key = JSON.stringify([this.#clientId, "GQL", repo, keyTag, payload]);
    const started: GqlFlight = { remaining: 0, rejected: false };
    const shared = this.#singleflight.run(
      key,
      ({ signal: end }: Flight) =>
        this.#fetchGraphqlRaw(repo, priority, payload, cacheKey, started, end),
      { ...(request.bypassTtl === true ? { bypassTtl: true } : {}), ...(signal ? { signal } : {}) },
    );
    let flight = this.#gqlFlight(key, started);
    flight.remaining++;
    let raw: GqlRaw;
    try {
      raw = (await shared) as GqlRaw;
      signal?.throwIfAborted(); // even a cache answer rejects once its caller left (R1-3)
    } catch (error) {
      flight.remaining--;
      throw error;
    }
    // On a Singleflight TTL hit, `shared` is a new resolved Promise wrapping the original `GqlRaw`.
    // Rebind to `raw.flight` so pending validators and permanent rejections stay shared.
    const fromTtl = raw.flight !== flight;
    if (fromTtl) {
      flight.remaining--;
      flight = raw.flight;
      flight.remaining++;
    }
    try {
      const data =
        validate === undefined
          ? (raw.rawData as T)
          : validate(raw.rawData, raw.fetchedAtMs, raw.fetchSeq);
      if (isThenable(data)) {
        void Promise.resolve(data as PromiseLike<unknown>).catch(() => {});
        throw new TypeError("GraphQL validator must be synchronous");
      }
      return {
        data,
        status: raw.status,
        fromCache: raw.fromCache,
        revalidated: raw.revalidated,
        fetchedAtMs: raw.fetchedAtMs,
        fetchSeq: raw.fetchSeq,
        fromTtl,
      };
    } catch (error) {
      flight.rejected = true;
      this.#singleflight.evictValue(key, raw);
      throw error;
    } finally {
      if (--flight.remaining === 0 && !flight.rejected && !raw.applied) {
        raw.applied = true;
        if (cacheKey !== undefined) {
          const body = raw.status === 200 ? raw.rawData : undefined;
          this.#etagCache.applyResponse(cacheKey, raw.status, raw.headers, body);
        }
        this.#shaper.recordSuccess();
      }
    }
  }
  /** `remaining` counts the callers validating one GqlRaw. The read in flight for `key` (the one
   * this call joined or started, or the refresh its cache hit started) is known by its promise. */
  #gqlFlight(key: string, started: GqlFlight): GqlFlight {
    const inflight = this.#singleflight.inflight(key);
    if (inflight === undefined) return started;
    if (!this.#gqlFlights.has(inflight)) this.#gqlFlights.set(inflight, started);
    return this.#gqlFlights.get(inflight) ?? started;
  }
  async #fetchGraphqlRaw(
    repo: string,
    priority: Priority,
    payload: string,
    cacheKey: string | undefined,
    flight: GqlFlight,
    signal: AbortSignal,
  ): Promise<GqlRaw> {
    const etagHeaders = cacheKey === undefined ? {} : this.#etagCache.requestHeaders(cacheKey);
    const init = {
      method: "POST",
      headers: { "Content-Type": "application/json", ...etagHeaders },
      body: payload,
      signal,
    };
    let fetchSeq = 0;
    const sent = () => {
      fetchSeq = ++gqlSeq;
    };
    const endpoint = graphqlEndpoint(this.#baseUrl);
    const response = await this.#request(endpoint, { repo, priority }, init, sent);
    const fetchedAtMs = this.#nowMs();
    if (response.status === 304) {
      if (cacheKey === undefined) throw new Error("Forge returned 304 without a cache key");
      const rawData = this.#etagCache.peek(cacheKey);
      if (rawData === undefined) throw new Error("Forge returned 304 without a cached body");
      return {
        rawData,
        status: 304,
        fromCache: true,
        revalidated: true,
        headers: response.headers,
        fetchedAtMs,
        fetchSeq,
        applied: false,
        flight,
      };
    }
    const envelope = record(await readJson(response));
    if (hasGraphqlRateLimitError(envelope)) {
      const delay = retryDelay(response.headers, fetchedAtMs);
      this.#shaper.recordRateLimit(delay);
      throw new ForgeRateLimitError(delay, "Forge GraphQL returned errors");
    }
    if (hasGraphqlErrors(envelope)) throw new Error("Forge GraphQL returned errors");
    const dataObj = record(envelope?.data);
    if (dataObj === undefined) throw new Error("Invalid forge GraphQL response: missing data");
    return {
      rawData: dataObj,
      status: 200,
      fromCache: false,
      revalidated: false,
      headers: response.headers,
      fetchedAtMs,
      fetchSeq,
      applied: false,
      flight,
    };
  }
  async preflightPullRequest(request: ForgePreflightRequest): Promise<ForgePreflightData> {
    const { owner, repo, number, priority } = request;
    const query = buildPreflightGraphqlDocument(owner, repo, number);
    const { data } = await this.graphql<ForgePreflightData>({
      repo: owner + "/" + repo,
      priority,
      query,
      validate: (payload) => {
        const pullRequest = record(record(record(payload)?.repository)?.pullRequest);
        if (pullRequest === undefined) throw new Error("Invalid forge GraphQL preflight response");
        return { repository: { pullRequest } };
      },
    });
    return data;
  }
  async requestJson<T>(request: ForgeSafeRequest): Promise<ForgeSafeResponse<T>> {
    validateSafetyClass(request);
    const url = resolveRestPath(this.#baseUrl, request.path);
    const { method, safety, idempotencyKey } = request;
    const maxAttempts = safety === "once" ? 1 : Math.max(1, Math.min(request.maxAttempts ?? 3, 5));
    const sleep =
      this.#options.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const headers = new Headers(request.headers);
    if (request.body !== undefined && !headers.has("Content-Type"))
      headers.set("Content-Type", "application/json");
    if (idempotencyKey !== undefined && idempotencyKey.trim() !== "")
      headers.set("Idempotency-Key", idempotencyKey.trim());
    const body = request.body === undefined ? undefined : JSON.stringify(request.body);
    const init: RequestInit = body === undefined ? { method, headers } : { method, headers, body };
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const outcome = await this.#sendSafeAttempt(url, request, init, safety);
      if (outcome.ok) {
        this.#shaper.recordSuccess();
        const parsed = await readSafeBody(outcome.response, method, safety);
        return { body: parsed as T, status: outcome.response.status, attempts: attempt, safety };
      }
      if (safety === "once" && outcome.ambiguous)
        throw new ForgeAmbiguousWriteError(outcome.status);
      if (!shouldRetryForgeFailure(safety, outcome) || attempt === maxAttempts) throw outcome.error;
      await sleep(outcome.retryAfterMs ?? Math.min(1000, 100 * 2 ** (attempt - 1)));
    }
    throw new Error("Forge request exhausted attempts");
  }
  async #sendSafeAttempt(
    url: URL,
    scope: PriorityScope,
    init: RequestInit,
    safety: ForgeSafetyClass,
  ): Promise<SafeAttempt> {
    await this.#admit(scope);
    let response: Response;
    try {
      response = await this.#fetch(url, init);
    } catch {
      return {
        ok: false,
        error: new Error("Forge request failed"),
        transport: true,
        rateLimited: false,
        ambiguous: safety === "once",
      };
    }
    if (response.ok) return { ok: true, response };
    const { status, headers } = response;
    const limited = await isSecondaryRateLimit(response, isRateLimitedStatus(status, headers));
    const retryAfterMs =
      limited || (isRetryableStatus(status) && headers.has("retry-after"))
        ? retryDelay(headers, this.#nowMs())
        : undefined;
    if (limited && retryAfterMs !== undefined) this.#shaper.recordRateLimit(retryAfterMs);
    void response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      error: new Error(`Forge request failed with HTTP ${status}`),
      status,
      transport: false,
      rateLimited: limited,
      ambiguous: isAmbiguousStatus(status),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }
  async #getJson(url: URL, request: ForgeJsonRequest): Promise<ForgeJsonResponse<unknown>> {
    const { cacheKey, ttlMs } = request;
    await this.#loadEtag(cacheKey);
    const headers = this.#etagCache.requestHeaders(cacheKey);
    const response = await this.#request(url, request, { headers });
    const status = response.status;
    if (status !== 200 && status !== 304) throw new Error(`Unexpected forge REST status ${status}`);
    this.#shaper.recordSuccess();
    const json = status === 200 ? await readJson(response) : undefined;
    const applied = this.#etagCache.applyResponse(cacheKey, status, response.headers, json);
    if (applied.kind === "uncached-304")
      throw new Error("Forge returned 304 without a cached body");

    const fetchedAtMs = this.#nowMs();
    const expiresAtMs = fetchedAtMs + ttlMs;
    const etag = this.#etagCache.metadata(cacheKey)?.etag;
    const persist = this.#options.persistEtag;
    if (etag !== undefined && persist !== undefined) {
      const body = JSON.stringify(applied.body);
      const entry = { cacheKey, etag, body, fetchedAtMs, expiresAtMs, updatedAtMs: fetchedAtMs };
      await sanitized("Failed to persist forge ETag entry", () => persist(entry));
    }
    const revalidated = status === 304;
    const body = applied.body;
    return { body, fetchedAtMs, expiresAtMs, status, fromCache: revalidated, revalidated };
  }
  async #loadEtag(key: string): Promise<void> {
    const load = this.#options.loadEtag;
    if (load === undefined || this.#etagCache.metadata(key) !== undefined) return;
    try {
      const entry = await load(key);
      if (entry !== undefined && this.#etagCache.metadata(key) === undefined) {
        this.#etagCache.applyResponse(key, 200, { etag: entry.etag }, JSON.parse(entry.body));
      }
    } catch {
      // Refresh from the forge when the persisted validator cannot be loaded.
    }
  }
  async #request(
    url: URL,
    scope: PriorityScope,
    init: RequestInit,
    sent?: () => void,
  ): Promise<Response> {
    await this.#admit(scope, init.signal ?? undefined);
    sent?.();
    const response = await sanitized("Forge request failed", () => this.#fetch(url, init));
    if (!response.ok && response.status !== 304) await this.#httpError(response);
    return response;
  }

  async #httpError(response: Response): Promise<never> {
    const { headers, status } = response;
    const limited = await isSecondaryRateLimit(response, isRateLimitedStatus(status, headers));
    void response.body?.cancel().catch(() => undefined);
    if (limited) {
      const delay = retryDelay(headers, this.#nowMs());
      this.#shaper.recordRateLimit(delay);
      throw new ForgeRateLimitError(delay, `Forge request failed with HTTP ${status}`);
    }
    throw new Error(`Forge request failed with HTTP ${status}`);
  }
  /** An abort before admission leaves the shaper queue, so nothing is sent later. `signal` is the
   * read's own: it aborts only once every reader left, so no caller sees this rejection. */
  #admit(scope: PriorityScope, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const cancelled = () => new Error("Forge request cancelled", { cause: signal?.reason });
      let release = (): void => undefined;
      const admit = () => {
        release(); // admitted: nothing is left to drop (R2-6)
        resolve();
      };
      const drop = () => {
        if (!this.#shaper.cancel({ ...scope, value: admit })) return;
        reject(cancelled());
        this.#sleep();
      };
      if (signal?.aborted === true) reject(cancelled());
      else if (!this.#shaper.enqueue({ ...scope, cost: 1, value: admit }))
        reject(new Error("Forge request queue is full"));
      else {
        release = onAbort(signal, drop);
        this.#drain();
      }
    });
  }
  #fetch(url: URL, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    const { token, fetchImpl = globalThis.fetch } = this.#options;
    headers.set("Accept", "application/vnd.github+json");
    if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
    return fetchImpl(url, { ...init, headers, redirect: "error" });
  }
  #drain(): void {
    for (const { value } of this.#shaper.drain()) value();
    const { pending, rate, retryAtMs } = this.#shaper.stats();
    if (pending === 0) return this.#sleep();
    if (wakes.has(this.#shaper)) return;
    const delay = Math.max(1, Math.min(50, 1000 / rate), retryAtMs - this.#nowMs());
    const wake = setTimeout(() => {
      wakes.delete(this.#shaper);
      this.#drain();
    }, delay);
    wakes.set(this.#shaper, wake);
  }
  /** The queue's wake timer goes with its last request, whichever client queued it (R3-4). */
  #sleep(): void {
    if (this.#shaper.stats().pending > 0) return;
    const wake = wakes.get(this.#shaper);
    if (wake !== undefined) clearTimeout(wake);
    wakes.delete(this.#shaper);
  }
}
