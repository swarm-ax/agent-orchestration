export type EtagCacheOptions = { maxEntries?: number; nowMs?: () => number };

export type EtagResponse<T> =
  | { kind: "revalidated"; body: T; savedPoints: 1 }
  | { kind: "response"; body: T; savedPoints: 0 }
  | { kind: "uncached-304"; savedPoints: 0 };

type CacheEntry<T> = { etag: string; body: T; validatedAtMs: number };
type ResponseHeaders = Headers | Readonly<Record<string, unknown>>;

function readEtag(headers: ResponseHeaders): string | undefined {
  const value: unknown =
    headers instanceof Headers
      ? headers.get("etag")
      : Object.entries(headers).find(([name]) => name.toLowerCase() === "etag")?.[1];
  if (typeof value !== "string") return undefined;
  // Entity tags are quoted, optionally weak, and exclude spaces and control characters.
  const tag = value.startsWith("W/") ? value.slice(2) : value;
  if (tag.length < 2 || !tag.startsWith('"') || !tag.endsWith('"')) return undefined;
  const opaque = tag.slice(1, -1);
  for (let i = 0; i < opaque.length; i++) {
    const code = opaque.charCodeAt(i);
    if (code < 33 || code === 34 || code === 127 || code > 255) return undefined;
  }
  return value;
}

/** Keys must identify a specific representation, including any authorization scope. */
export class EtagCache<T = unknown> {
  readonly #cache = new Map<string, CacheEntry<T>>();
  readonly #maxEntries: number;
  readonly #nowMs: () => number;
  #hits304 = 0;
  #misses200 = 0;

  constructor(options: EtagCacheOptions = {}) {
    this.#maxEntries = options.maxEntries ?? 256;
    this.#nowMs = options.nowMs ?? Date.now;
    if (!Number.isSafeInteger(this.#maxEntries) || this.#maxEntries < 0) {
      throw new RangeError("maxEntries must be a nonnegative safe integer");
    }
  }

  requestHeaders(key: string): Record<string, string> {
    const cached = this.#cache.get(key);
    return cached === undefined ? {} : { "If-None-Match": cached.etag };
  }

  applyResponse(key: string, status: number, headers: ResponseHeaders, body: T): EtagResponse<T> {
    if (status === 304) {
      const cached = this.#cache.get(key);
      if (cached === undefined) return { kind: "uncached-304", savedPoints: 0 };
      this.#store(key, readEtag(headers) ?? cached.etag, cached.body);
      this.#hits304++;
      return { kind: "revalidated", body: cached.body, savedPoints: 1 };
    }
    if (status === 200) {
      this.#misses200++;
      this.#cache.delete(key);
      const etag = readEtag(headers);
      if (etag !== undefined && this.#maxEntries > 0) this.#store(key, etag, body);
    }
    return { kind: "response", body, savedPoints: 0 };
  }

  peek(key: string): T | undefined {
    return this.#cache.get(key)?.body;
  }

  metadata(key: string): { etag: string; validatedAtMs: number } | undefined {
    const entry = this.#cache.get(key);
    if (entry === undefined) return undefined;
    return { etag: entry.etag, validatedAtMs: entry.validatedAtMs };
  }

  stats(): { hits304: number; misses200: number; entries: number } {
    return { hits304: this.#hits304, misses200: this.#misses200, entries: this.#cache.size };
  }

  #store(key: string, etag: string, body: T): void {
    const entry = { etag, body, validatedAtMs: this.#nowMs() };
    this.#cache.delete(key);
    this.#cache.set(key, entry);
    if (this.#cache.size > this.#maxEntries) {
      const oldest = this.#cache.keys().next();
      if (oldest.done !== true) this.#cache.delete(oldest.value);
    }
  }
}

const alphanumeric = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function validName(value: string, allowed: string, maxLength: number): boolean {
  if (value.length === 0 || value.length > maxLength) return false;
  for (const char of value) {
    if (!allowed.includes(char)) return false;
  }
  return true;
}

export function buildPreflightGraphqlQuery(owner: string, repo: string, prNumber: number): string {
  if (
    !validName(owner, alphanumeric + "-", 39) ||
    owner.startsWith("-") ||
    owner.endsWith("-") ||
    owner.includes("--")
  ) {
    throw new RangeError("Invalid repository owner");
  }
  if (!validName(repo, alphanumeric + "_.-", 100) || repo === "." || repo === "..") {
    throw new RangeError("Invalid repository name");
  }
  if (!Number.isInteger(prNumber) || prNumber < 1 || prNumber > 2_147_483_647) {
    throw new RangeError("Invalid pull request number");
  }
  return `query Preflight {
  repository(owner: "${owner}", name: "${repo}") {
    pullRequest(number: ${prNumber}) {
      headRefOid baseRefName merged mergeCommit { oid } mergeQueueEntry { id enqueuedAt }
      mergeStateStatus reviewDecision isDraft
      commits(last: 1) { nodes { commit { oid statusCheckRollup {
        contexts(first: 100) { pageInfo { endCursor hasNextPage } nodes {
          ... on CheckRun { name status conclusion isRequired(pullRequestNumber: ${prNumber}) }
          ... on StatusContext { context state isRequired(pullRequestNumber: ${prNumber}) }
        } }
      } } } }
      timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes { ... on RemovedFromMergeQueueEvent { createdAt reason } }
      }
    }
  }
}`;
}
