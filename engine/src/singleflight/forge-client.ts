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
export type ForgeClientOptions = {
  fetchImpl?: typeof fetch;
  token?: string;
  baseUrl?: string;
  singleflight?: Singleflight<unknown>;
  etagCache?: EtagCache;
  shaper?: BurstShaper<() => void>;
  nowMs?: () => number;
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
    await new Promise<void>((admit, reject) => {
      const { repo, priority } = scope;
      const queued = this.#shaper.enqueue({ repo, priority, cost: 1, value: admit });
      if (queued) this.#drain();
      else reject(new Error("Forge request queue is full"));
    });
    const response = await sanitized("Forge request failed", () => {
      const headers = new Headers(init.headers);
      const { token, fetchImpl = globalThis.fetch } = this.#options;
      headers.set("Accept", "application/vnd.github+json");
      if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
      return fetchImpl(url, { ...init, headers, redirect: "error" });
    });
    if (!response.ok && response.status !== 304) await this.#httpError(response);
    return response;
  }

  async #httpError(response: Response): Promise<never> {
    const { headers, status } = response;
    const signaled = headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0";
    let limited = status === 429 || (status === 403 && signaled);
    if (response.status === 403 && !limited) {
      const message = (await response.text().catch(() => "")).toLowerCase();
      limited = message.includes("secondary rate limit") || message.includes("abuse detection");
    }
    if (limited) this.#shaper.recordRateLimit(retryDelay(headers, this.#nowMs()));
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Forge request failed with HTTP ${response.status}`);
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
