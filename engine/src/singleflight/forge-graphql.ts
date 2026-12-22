import { isIP } from "node:net";

import type { Priority } from "./burst-shaper.ts";
import { buildPreflightGraphqlQuery } from "./etag-cache.ts";

const READ_ONLY_QUERY_BRAND = Symbol("ReadOnlyGraphqlQuery");
const registeredReadOnlyQueries = new WeakSet<ReadOnlyGraphqlQuery>();

/**
 * Opaque handle for a client-constructed read-only GraphQL query document.
 * Arbitrary caller strings cannot satisfy this brand at runtime or compile time.
 */
export type ReadOnlyGraphqlQuery = {
  readonly [READ_ONLY_QUERY_BRAND]: true;
  readonly query: string;
};

// Module-private: only concrete client-owned read-only query builders below may register handles.
function createReadOnlyGraphqlQuery(query: string): ReadOnlyGraphqlQuery {
  const doc: ReadOnlyGraphqlQuery = Object.freeze({
    [READ_ONLY_QUERY_BRAND]: true as const,
    query,
  });
  registeredReadOnlyQueries.add(doc);
  return doc;
}

const alphanumeric = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function validRepoSegment(value: string, allowed: string, maxLength: number): boolean {
  if (value.length === 0 || value.length > maxLength) return false;
  for (const char of value) {
    if (!allowed.includes(char)) return false;
  }
  return true;
}

export function splitRepo(full: string): [string, string] {
  const parts = full.split("/");
  if (parts.length !== 2) throw new RangeError("Invalid repository identifier");
  const [owner, repo] = parts;
  if (
    owner === undefined ||
    repo === undefined ||
    !validRepoSegment(owner, alphanumeric + "-", 39) ||
    owner.startsWith("-") ||
    owner.endsWith("-") ||
    owner.includes("--") ||
    !validRepoSegment(repo, alphanumeric + "_.-", 100) ||
    repo === "." ||
    repo === ".."
  ) {
    throw new RangeError("Invalid repository identifier");
  }
  return [owner, repo];
}

/** Whether `full` is an owner/name the forge accepts: the rule splitRepo enforces. */
export function isRepoIdentifier(full: string): boolean {
  try {
    splitRepo(full);
    return true;
  } catch {
    return false;
  }
}

export function buildBatchedRepoQuery(
  owner: string,
  repo: string,
  numbers: readonly number[],
): string {
  splitRepo(`${owner}/${repo}`);
  if (numbers.length === 0) throw new RangeError("Batch query requires at least one number");
  const fields: string[] = [];
  for (const num of numbers) {
    if (!Number.isInteger(num) || num < 1 || num > 2_147_483_647) {
      throw new RangeError("Invalid issue or pull request number");
    }
    fields.push(
      `r${num}: issueOrPullRequest(number: ${num}) { ... on Issue { issueState: state } ... on PullRequest { pullState: state headRefOid baseRefName files(first: 100) { pageInfo { hasNextPage } nodes { path } } } }`,
    );
  }
  return `query BatchObserve { repository(owner: "${owner}", name: "${repo}") { ${fields.join(" ")} } }`;
}

export function buildBatchGraphqlDocument(
  owner: string,
  repo: string,
  numbers: readonly number[],
): ReadOnlyGraphqlQuery {
  return createReadOnlyGraphqlQuery(buildBatchedRepoQuery(owner, repo, numbers));
}

export function buildPreflightGraphqlDocument(
  owner: string,
  repo: string,
  prNumber: number,
): ReadOnlyGraphqlQuery {
  return createReadOnlyGraphqlQuery(buildPreflightGraphqlQuery(owner, repo, prNumber));
}

export function isReadOnlyGraphqlQuery(value: unknown): value is ReadOnlyGraphqlQuery {
  return (
    typeof value === "object" &&
    value !== null &&
    registeredReadOnlyQueries.has(value as ReadOnlyGraphqlQuery)
  );
}

export type ForgeGraphqlRequest<T = unknown> = {
  repo: string;
  priority: Priority;
  query: ReadOnlyGraphqlQuery;
  variables?: Readonly<Record<string, unknown>>;
  /** Optional shared-cache validator key enabling HTTP 304 conditional revalidation. */
  cacheKey?: string;
  /** Skip Singleflight TTL cache lookup while still coalescing onto any active inflight fetch. */
  bypassTtl?: boolean;
  /** Leaves the shared read early; the request is aborted once every caller has left. */
  signal?: AbortSignal;
  /** Optional validator run BEFORE persisting ETag or reporting a successful revalidation. */
  validate?: (data: unknown, fetchedAtMs: number, fetchSeq: number) => T;
};

export type ForgeGraphqlResponse<T> = {
  data: T;
  status: 200 | 304;
  fromCache: boolean;
  revalidated: boolean;
  fetchedAtMs: number;
  fetchSeq: number;
  fromTtl: boolean;
};

export class ForgeRateLimitError extends Error {
  readonly rateLimited = true;
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number, message = "Forge rate limited") {
    super(message);
    this.name = "ForgeRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function sanitized<T>(message: string, action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch {
    throw new Error(message);
  }
}

export function readJson(response: Response): Promise<unknown> {
  return sanitized("Invalid forge JSON response", () => response.json());
}

export async function readSafeBody(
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

export type SafeAttempt =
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

export function parseBaseUrl(baseUrl: string): string {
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

export function resolveRestPath(base: string, path: string): URL {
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

export function retryDelay(headers: Headers, nowMs: number): number {
  const retry = headers.get("retry-after")?.trim() ?? "";
  const reset = headers.get("x-ratelimit-reset")?.trim() ?? "";
  let delay = NaN;
  if (retry !== "") {
    const seconds = Number(retry);
    delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retry) - nowMs;
  } else if (reset !== "") delay = Number(reset) * 1000 - nowMs;
  return Number.isNaN(delay) ? 60_000 : Math.max(0, Math.min(delay, 120_000));
}

export function graphqlEndpoint(baseUrl: string): URL {
  const endpoint = new URL(baseUrl).pathname.endsWith("/api/v3") ? baseUrl.slice(0, -3) : baseUrl;
  return new URL(endpoint + "/graphql");
}

export function hasGraphqlRateLimitError(envelope: Record<string, unknown> | undefined): boolean {
  const errors = envelope?.errors;
  return (
    Array.isArray(errors) &&
    errors.some((error) => isRecord(error) && error.type === "RATE_LIMITED")
  );
}

export function hasGraphqlErrors(envelope: Record<string, unknown> | undefined): boolean {
  const errors = envelope?.errors;
  return errors !== undefined && (!Array.isArray(errors) || errors.length > 0);
}

export function isRateLimitedStatus(status: number, headers: Headers): boolean {
  const hasHint = headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0";
  return status === 429 || (status === 403 && hasHint);
}

export const isAmbiguousStatus = (s: number): boolean => s >= 500 && s < 600;
export const isRetryableStatus = (s: number): boolean =>
  s === 500 || s === 502 || s === 503 || s === 504;

export async function isSecondaryRateLimit(
  response: Response,
  alreadyLimited: boolean,
): Promise<boolean> {
  if (response.status !== 403 || alreadyLimited) return alreadyLimited;
  const text = (await response.text().catch(() => "")).toLowerCase();
  return text.includes("secondary rate limit") || text.includes("abuse detection");
}

export type GqlFlight = { remaining: number; rejected: boolean };

export type GqlRaw = {
  rawData: unknown;
  status: 200 | 304;
  fromCache: boolean;
  revalidated: boolean;
  headers: Headers;
  fetchedAtMs: number;
  fetchSeq: number;
  applied: boolean;
  flight: GqlFlight;
};

export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export type ForgeSafetyClass = "read" | "idempotent" | "once";
export type ForgeHttpMethod = "GET" | "HEAD" | "OPTIONS" | "POST" | "PUT" | "PATCH" | "DELETE";
const READ_ONLY_METHODS = new Set<ForgeHttpMethod>(["GET", "HEAD", "OPTIONS"]);
const IDEMPOTENT_METHODS = new Set<ForgeHttpMethod>(["PUT", "DELETE", "HEAD", "OPTIONS"]);
/** POST paths verified to deduplicate by Idempotency-Key (empty: GitHub issue POST does not). */
const VERIFIED_IDEMPOTENT_POST_PATHS: readonly string[] = [];

export type ForgeSafeRequest = {
  repo: string;
  priority: Priority;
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

export function validateSafetyClass(request: ForgeSafeRequest): void {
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
