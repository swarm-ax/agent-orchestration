import { isIP } from "node:net";

import { BurstShaper, type Priority } from "./burst-shaper.ts";
import { buildPreflightGraphqlQuery, EtagCache } from "./etag-cache.ts";
import { Singleflight } from "./singleflight.ts";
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
function parseBaseUrl(baseUrl: string): string {
  const url = URL.parse(baseUrl);
  if (url === null || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid forge base URL");
  }
  const host = url.hostname;
  const loopback =
    host === "localhost" || host === "[::1]" || (isIP(host) === 4 && host.startsWith("127."));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Forge base URL must use HTTPS or loopback HTTP");
  }
  const path = url.pathname;
  return url.origin + (path.endsWith("/") ? path.slice(0, -1) : path);
}

function unsafeSegment(segment: string): boolean {
  try {
    const part = decodeURIComponent(segment);
    return part === "." || part === ".." || ["/", "\\", "%"].some((char) => part.includes(char));
  } catch {
    return true;
  }
}
function resolveRestPath(base: string, path: string): URL {
  const pathname = path.split("?", 1)[0] ?? "";
  if (
    !pathname ||
    path.trim() !== path ||
    pathname.startsWith("//") ||
    pathname.includes(":") ||
    path.includes("#") ||
    pathname.split("/").some(unsafeSegment) ||
    path.split("").some((char) => char.charCodeAt(0) < 32)
  ) {
    throw new Error("Invalid forge REST path");
  }
  return new URL(base + (path.startsWith("/") ? path : "/" + path));
}
function retryDelay(headers: Headers, nowMs: number): number {
  const retry = headers.get("retry-after")?.trim() ?? "";
  const reset = headers.get("x-ratelimit-reset")?.trim() ?? "";
  let delay = NaN;
  if (retry !== "") {
    const seconds = Number(retry);
    delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retry) - nowMs;
  } else if (reset !== "") delay = Number(reset) * 1000 - nowMs;
  return Number.isNaN(delay) ? 60_000 : Math.max(0, Math.min(delay, 120_000));
}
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
  async preflightPullRequest(request: ForgePreflightRequest): Promise<ForgePreflightData> {
    const { owner, repo, number, priority } = request;
    const query = buildPreflightGraphqlQuery(owner, repo, number);
    const key = JSON.stringify([this.#clientId, "POST", owner, repo, number]);
    const base = this.#baseUrl;
    const endpoint = new URL(base).pathname.endsWith("/api/v3") ? base.slice(0, -3) : base;
    return this.#singleflight.run(key, async () => {
      const scope = { repo: owner + "/" + repo, priority };
      const headers = { "Content-Type": "application/json" };
      const init = { method: "POST", headers, body: JSON.stringify({ query }) };
      const response = await this.#request(new URL(endpoint + "/graphql"), scope, init);
      const envelope = record(await readJson(response));
      const errors = envelope?.errors;
      if (Array.isArray(errors) && errors.some((error) => record(error)?.type === "RATE_LIMITED")) {
        this.#shaper.recordRateLimit(retryDelay(response.headers, this.#nowMs()));
      }
      if (errors !== undefined && (!Array.isArray(errors) || errors.length > 0)) {
        throw new Error("Forge GraphQL returned errors");
      }
      const repository = record(record(envelope?.data)?.repository);
      const pullRequest = record(repository?.pullRequest);
      if (pullRequest === undefined) throw new Error("Invalid forge GraphQL preflight response");
      this.#shaper.recordSuccess();
      return { repository: { pullRequest } };
    }) as Promise<ForgePreflightData>;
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
    if (limited) this.#shaper.recordRateLimit(retryDelay(headers, this.#nowMs()));
    void response.body?.cancel().catch(() => undefined);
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
