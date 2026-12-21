import { isIP } from "node:net";

import type { Priority } from "./burst-shaper.ts";

export type ForgeGraphqlRequest = {
  repo: string;
  priority: Priority;
  query: string;
  variables?: Readonly<Record<string, unknown>>;
  /** Optional shared-cache validator key enabling HTTP 304 conditional revalidation. */
  cacheKey?: string;
};

export type ForgeGraphqlResponse<T> = {
  data: T;
  status: 200 | 304;
  fromCache: boolean;
  revalidated: boolean;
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

function skipGraphqlString(source: string, start: number): number {
  const triple = source.slice(start, start + 3) === '"""';
  let i = start + (triple ? 3 : 1);
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (triple) {
      if (source.slice(i, i + 3) === '"""') return i + 3;
      i++;
      continue;
    }
    if (source[i] === '"') return i + 1;
    i++;
  }
  throw new Error("Unterminated string in GraphQL document");
}

function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_";
}

function isIdentChar(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function validateTopLevelKeyword(
  word: string,
  state: { ops: number; sawShorthand: boolean },
): void {
  if (word === "mutation" || word === "subscription") {
    throw new Error(`Forge GraphQL only allows read-only query operations, got "${word}"`);
  }
  if (word === "query") {
    state.ops++;
    return;
  }
  if (word === "fragment") return;
  if (state.ops === 0 && !state.sawShorthand) {
    throw new Error(`Forge GraphQL rejected unsupported top-level token "${word}"`);
  }
}

function skipGraphqlTrivia(source: string, i: number): number {
  const ch = source[i] ?? "";
  if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ",") return i + 1;
  if (ch === "#") {
    const nl = source.indexOf("\n", i);
    return nl === -1 ? source.length : nl + 1;
  }
  if (ch === '"') return skipGraphqlString(source, i);
  return -1;
}

function readIdentEnd(source: string, start: number): number {
  let end = start + 1;
  while (end < source.length && isIdentChar(source[end] ?? "")) end++;
  return end;
}

/**
 * Verify that a GraphQL document contains only read-only `query` operations
 * (and optional `fragment` definitions), rejecting mutations, subscriptions,
 * comments/string decoys, and empty documents before any HTTP request is sent.
 */
export function assertReadOnlyGraphqlQuery(source: string): void {
  const state = { ops: 0, sawShorthand: false };
  let depth = 0;
  let i = 0;
  let afterKeyword = false;
  while (i < source.length) {
    const skipped = skipGraphqlTrivia(source, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }
    const ch = source[i] ?? "";
    if (ch === "{") {
      if (depth === 0 && !afterKeyword) {
        state.sawShorthand = true;
        state.ops++;
      }
      if (depth === 0) afterKeyword = false;
      depth++;
      i++;
      continue;
    }
    if (ch === "}") {
      if (--depth < 0) throw new Error("Unbalanced braces in GraphQL document");
      i++;
      continue;
    }
    if (depth === 0 && isIdentStart(ch)) {
      const end = readIdentEnd(source, i);
      const word = source.slice(i, end);
      if (!afterKeyword) {
        validateTopLevelKeyword(word, state);
        afterKeyword = word === "query" || word === "fragment";
      }
      i = end;
      continue;
    }
    i++;
  }
  if (depth !== 0) throw new Error("Unbalanced braces in GraphQL document");
  if (state.ops === 0 || (state.sawShorthand && state.ops > 1)) {
    throw new Error("Forge GraphQL requires at least one valid read-only query operation");
  }
}
