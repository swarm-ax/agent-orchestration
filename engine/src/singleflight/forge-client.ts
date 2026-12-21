import { BurstShaper, type Priority } from "./burst-shaper.ts";
import { EtagCache } from "./etag-cache.ts";
import {
  buildPreflightGraphqlDocument,
  ForgeRateLimitError,
  graphqlEndpoint,
  hasGraphqlErrors,
  hasGraphqlRateLimitError,
  isReadOnlyGraphqlQuery,
  parseBaseUrl,
  resolveRestPath,
  retryDelay,
  type ForgeGraphqlRequest,
  type ForgeGraphqlResponse,
  type ReadOnlyGraphqlQuery,
} from "./forge-graphql.ts";
import { Singleflight } from "./singleflight.ts";
export {
  ForgeRateLimitError,
  type ForgeGraphqlRequest,
  type ForgeGraphqlResponse,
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
export type ForgeSafetyClass = "read" | "idempotent" | "once";
type ForgeHttpMethod = "GET" | "HEAD" | "OPTIONS" | "POST" | "PUT" | "PATCH" | "DELETE";
const READ_ONLY_METHODS = new Set<ForgeHttpMethod>(["GET", "HEAD", "OPTIONS"]);
const IDEMPOTENT_METHODS = new Set<ForgeHttpMethod>(["PUT", "DELETE", "HEAD", "OPTIONS"]);
/** POST paths verified to deduplicate by Idempotency-Key (empty: GitHub issue POST does not). */
const VERIFIED_IDEMPOTENT_POST_PATHS: readonly string[] = [];
export type ForgeSafeRequest = PriorityScope & {
  method: ForgeHttpMethod;
  path: string;
  body?: unknown;
  headers?: Readonly<Record<string, string>>;
  safety: ForgeSafetyClass;
  /** Required for allowlisted verified-idempotent POST endpoints. Sent as Idempotency-Key. */
  idempotencyKey?: string;
  /** Maximum attempts for "read" and "idempotent" (default 3). Ignored for "once". */
  maxAttempts?: number;
};
export type ForgeSafeResponse<T> = {
  body: T;
  status: number;
  attempts: number;
  safety: ForgeSafetyClass;
};
export class ForgeAmbiguousWriteError extends Error {
  readonly safety = "once" as const;
  readonly ambiguous = true;
  readonly status: number | undefined;
  constructor(status?: number) {
    const detail = status === undefined ? "transport failure" : `HTTP ${status}`;
    super(
      `Forge once-only write encountered ambiguous ${detail}; verify remote state before retrying`,
    );
    this.name = "ForgeAmbiguousWriteError";
    this.status = status;
  }
}
export function shouldRetryForgeFailure(
  safety: ForgeSafetyClass,
  failure: { status?: number | undefined; transport?: boolean; rateLimited?: boolean },
): boolean {
  if (safety === "once") return false;
  if (failure.transport === true || failure.rateLimited === true) return true;
  const status = failure.status;
  return status === 500 || status === 502 || status === 503 || status === 504;
}
export type ForgeClientOptions = {
  fetchImpl?: typeof fetch;
  token?: string;
  baseUrl?: string;
  singleflight?: Singleflight<unknown>;
  etagCache?: EtagCache;
  shaper?: BurstShaper<() => void>;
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
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
async function sanitized<T>(message: string, action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch {
    throw new Error(message);
  }
}
function validateSafetyClass(request: ForgeSafeRequest): void {
  const { method, safety, path, idempotencyKey } = request;
  if (safety === "read" && !READ_ONLY_METHODS.has(method))
    throw new Error(`Forge safety class "read" does not allow ${method}`);
  if (safety !== "read" && READ_ONLY_METHODS.has(method))
    throw new Error(`Forge ${method} must use safety class "read"`);
  if (safety === "idempotent" && !IDEMPOTENT_METHODS.has(method)) {
    const pathname = path.split("?", 1)[0] ?? "";
    if (method !== "POST" || !VERIFIED_IDEMPOTENT_POST_PATHS.includes(pathname))
      throw new Error(
        `Forge ${method} on "${pathname}" cannot use safety "idempotent"; use "once" unless allowlisted`,
      );
    if ((idempotencyKey?.trim() ?? "") === "")
      throw new Error('Forge POST with safety "idempotent" requires a non-empty idempotencyKey');
  }
}
function isRateLimitedStatus(status: number, headers: Headers): boolean {
  const hasHint = headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0";
  return status === 429 || (status === 403 && hasHint);
}
const isAmbiguousStatus = (s: number): boolean => s >= 500 && s < 600;
const isRetryableStatus = (s: number): boolean => s === 500 || s === 502 || s === 503 || s === 504;
async function isSecondaryRateLimit(response: Response, alreadyLimited: boolean): Promise<boolean> {
  if (response.status !== 403 || alreadyLimited) return alreadyLimited;
  const text = (await response.text().catch(() => "")).toLowerCase();
  return text.includes("secondary rate limit") || text.includes("abuse detection");
}
async function readSafeBody(
  response: Response,
  method: ForgeHttpMethod,
  safety: ForgeSafetyClass,
): Promise<unknown> {
  if (response.status === 204 || method === "HEAD") return undefined;
  try {
    return await readJson(response);
  } catch (error) {
    if (safety === "once") throw new ForgeAmbiguousWriteError(response.status);
    throw error;
  }
}
type SafeAttempt =
  | { ok: true; response: Response }
  | {
      ok: false;
      error: Error;
      status?: number;
      transport: boolean;
      rateLimited: boolean;
      ambiguous: boolean;
      retryAfterMs?: number;
    };
function readJson(response: Response): Promise<unknown> {
  return sanitized("Invalid forge JSON response", () => response.json());
}

export class ForgeClient {
  readonly #options: ForgeClientOptions;
  readonly #baseUrl: string;
  readonly #nowMs: () => number;
  readonly #singleflight: Singleflight<unknown>;
  readonly #etagCache: EtagCache;
  readonly #shaper: BurstShaper<() => void>;
  readonly #clientId = clientId++;
  readonly #gqlFlights = new Map<string, { remaining: number; rejected: boolean }>();
  #wake: ReturnType<typeof setTimeout> | undefined;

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
    const { repo, priority, query, variables, cacheKey, validate } = request;
    if (!isReadOnlyGraphqlQuery(query)) {
      throw new Error("Forge GraphQL only accepts client-constructed read-only query documents");
    }
    const payload = JSON.stringify(
      variables === undefined ? { query: query.query } : { query: query.query, variables },
    );
    const keyTag = cacheKey === undefined ? "none" : "k:" + cacheKey;
    const key = JSON.stringify([this.#clientId, "GQL", repo, keyTag, payload]);
    let flight = this.#gqlFlights.get(key);
    if (flight === undefined) {
      flight = { remaining: 0, rejected: false };
      this.#gqlFlights.set(key, flight);
    }
    flight.remaining++;
    const current = flight;
    let raw: {
      rawData: unknown;
      status: 200 | 304;
      fromCache: boolean;
      revalidated: boolean;
      headers: Headers;
      applied: boolean;
    };
    try {
      raw = (await this.#singleflight.run(key, () =>
        this.#fetchGraphqlRaw(repo, priority, payload, cacheKey).finally(() => {
          if (this.#gqlFlights.get(key) === current) this.#gqlFlights.delete(key);
        }),
      )) as typeof raw;
      if (this.#gqlFlights.get(key) === current) this.#gqlFlights.delete(key);
    } catch (error) {
      if (this.#gqlFlights.get(key) === current) this.#gqlFlights.delete(key);
      --current.remaining;
      throw error;
    }
    try {
      return {
        data: validate === undefined ? (raw.rawData as T) : validate(raw.rawData),
        status: raw.status,
        fromCache: raw.fromCache,
        revalidated: raw.revalidated,
      };
    } catch (error) {
      current.rejected = true;
      throw error;
    } finally {
      if (--current.remaining === 0 && !current.rejected && !raw.applied) {
        raw.applied = true;
        if (cacheKey !== undefined) {
          const body = raw.status === 200 ? raw.rawData : undefined;
          this.#etagCache.applyResponse(cacheKey, raw.status, raw.headers, body);
        }
        this.#shaper.recordSuccess();
      }
    }
  }
  async #fetchGraphqlRaw(repo: string, priority: Priority, payload: string, cacheKey?: string) {
    const etagHeaders = cacheKey === undefined ? {} : this.#etagCache.requestHeaders(cacheKey);
    const headers = { "Content-Type": "application/json", ...etagHeaders };
    const init = { method: "POST", headers, body: payload };
    const response = await this.#request(graphqlEndpoint(this.#baseUrl), { repo, priority }, init);
    if (response.status === 304) {
      if (cacheKey === undefined) throw new Error("Forge returned 304 without a cache key");
      const rawData = this.#etagCache.peek(cacheKey);
      if (rawData === undefined) throw new Error("Forge returned 304 without a cached body");
      return {
        rawData,
        status: 304 as const,
        fromCache: true,
        revalidated: true,
        headers: response.headers,
        applied: false,
      };
    }
    const envelope = record(await readJson(response));
    if (hasGraphqlRateLimitError(envelope)) {
      const delay = retryDelay(response.headers, this.#nowMs());
      this.#shaper.recordRateLimit(delay);
      throw new ForgeRateLimitError(delay, "Forge GraphQL returned errors");
    }
    if (hasGraphqlErrors(envelope)) throw new Error("Forge GraphQL returned errors");
    const dataObj = record(envelope?.data);
    if (dataObj === undefined) throw new Error("Invalid forge GraphQL response: missing data");
    return {
      rawData: dataObj,
      status: 200 as const,
      fromCache: false,
      revalidated: false,
      headers: response.headers,
      applied: false,
    };
  }
  async preflightPullRequest(request: ForgePreflightRequest): Promise<ForgePreflightData> {
    const { owner, repo, number, priority } = request;
    const query = buildPreflightGraphqlDocument(owner, repo, number);
    const { data } = await this.graphql<unknown>({ repo: owner + "/" + repo, priority, query });
    const pullRequest = record(record(record(data)?.repository)?.pullRequest);
    if (pullRequest === undefined) throw new Error("Invalid forge GraphQL preflight response");
    return { repository: { pullRequest } };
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
  async #request(url: URL, scope: PriorityScope, init: RequestInit): Promise<Response> {
    await this.#admit(scope);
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
  #admit(scope: PriorityScope): Promise<void> {
    return new Promise<void>((admit, reject) => {
      if (this.#shaper.enqueue({ ...scope, cost: 1, value: admit })) this.#drain();
      else reject(new Error("Forge request queue is full"));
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
    if (pending === 0 || this.#wake !== undefined) return;
    const delay = Math.max(1, Math.min(50, 1000 / rate), retryAtMs - this.#nowMs());
    this.#wake = setTimeout(() => {
      this.#wake = undefined;
      this.#drain();
    }, delay);
  }
}
