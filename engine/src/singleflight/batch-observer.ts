import {
  BatchSemaphore,
  buildBatchedRepoQuery,
  buildBatchGraphqlDocument,
  formatObserverCursorKey,
  parseBatchNodes,
  partitionObserveTargets,
  splitRepo,
  type BatchObserverOptions,
  type BatchWork,
  type CursorAdvanceInput,
  type ObservedItem,
  type ObservedState,
  type ObserveMode,
  type ObserveOptions,
  type ObserverCursorResult,
  type ObserverEnvelope,
  type ObserverTelemetry,
  type ObserveResult,
  type ObserveTarget,
} from "./batch-observer-query.ts";
import type { BurstShaper, Priority } from "./burst-shaper.ts";
import { ForgeRateLimitError, type ForgeClient } from "./forge-client.ts";
import { detectPrOverlaps, type CachedPrEntry, type PrOverlapReport } from "./overlap.ts";
import { Singleflight } from "./singleflight.ts";

export {
  buildBatchedRepoQuery,
  buildBatchGraphqlDocument,
  formatObserverCursorKey,
  type BatchObserverOptions,
  type CursorAdvanceInput,
  type ObservedItem,
  type ObservedState,
  type ObserveMode,
  type ObserveOptions,
  type ObserverCursorResult,
  type ObserverEnvelope,
  type ObserverTelemetry,
  type ObserveResult,
  type ObserveTarget,
};

type BatchEntry = { seq: number; item: ObservedItem; fromTtl?: boolean };
const batchKey = (repo: string, numbers: readonly number[]) => `batch:${repo}:${numbers.join(",")}`;

function itemKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

export class BatchObserver {
  readonly #client: ForgeClient;
  readonly #maxBatchSize: number;
  readonly #maxConcurrency: number;
  readonly #freshTtlMs: number;
  readonly #staleTtlMs: number;
  readonly #nowMs: () => number;
  readonly #singleflight: Singleflight<unknown>;
  readonly #shaper: BurstShaper<() => void> | undefined;
  readonly #cache = new Map<string, ObservedItem>();
  readonly #appliedSeq = new Map<string, { seq: number; fetchedAtMs: number }>();
  readonly #cursorEntries = new Map<string, ObserverEnvelope>();
  readonly #batchWaiters = new Map<string, number>();
  readonly #semaphore: BatchSemaphore;
  #cursor = 0;
  #requests = 0;
  #cacheHits = 0;
  #staleServed = 0;
  #revalidated304 = 0;
  #rateLimitWaitMs = 0;
  #emittedEnvelopes = 0;
  #dedupedPolls = 0;

  constructor(options: BatchObserverOptions) {
    this.#client = options.client;
    this.#maxBatchSize = options.maxBatchSize ?? 50;
    this.#maxConcurrency = options.maxConcurrency ?? 8;
    this.#freshTtlMs = options.freshTtlMs ?? 30_000;
    this.#staleTtlMs = options.staleTtlMs ?? 300_000;
    this.#nowMs = options.nowMs ?? Date.now;
    this.#singleflight = options.singleflight ?? new Singleflight();
    this.#shaper = options.shaper;
    if (
      !Number.isSafeInteger(this.#maxBatchSize) ||
      this.#maxBatchSize < 1 ||
      this.#maxBatchSize > 100
    ) {
      throw new RangeError("maxBatchSize must be an integer in [1, 100]");
    }
    if (!Number.isSafeInteger(this.#maxConcurrency) || this.#maxConcurrency < 1) {
      throw new RangeError("maxConcurrency must be a positive safe integer");
    }
    this.#semaphore = new BatchSemaphore(this.#maxConcurrency);
    if (this.#freshTtlMs < 0 || this.#staleTtlMs < 0) {
      throw new RangeError("Cache TTLs must be nonnegative");
    }
  }

  seedCache(entries: readonly ObservedItem[]): void {
    for (const entry of entries) {
      this.#cache.set(itemKey(entry.repo, entry.number), { ...entry });
    }
  }

  async observe(
    targets: readonly ObserveTarget[],
    options: ObserveOptions = {},
  ): Promise<ObserveResult> {
    const mode = options.mode ?? "board";
    const priority = options.priority ?? (mode === "land-check" ? "P0" : "P2");
    const now = this.#nowMs();
    const rateLimited = this.#shaper !== undefined && this.#shaper.stats().retryAtMs > now;
    const preferStale = mode === "board" && (options.busy === true || rateLimited);
    const { items, batches } = partitionObserveTargets(targets, this.#maxBatchSize, (target) =>
      mode === "board" ? this.#readBoardCache(target, now, preferStale) : undefined,
    );
    const envelopes: ObserverEnvelope[] = [];
    const targetMeta = new Map<string, ObserveTarget>();
    for (const target of targets) targetMeta.set(itemKey(target.repo, target.number), target);
    const fetched = await this.#runBounded(batches, mode, priority);
    for (const { seq, item: rawItem } of fetched) {
      const target = targetMeta.get(itemKey(rawItem.repo, rawItem.number));
      const item: ObservedItem = {
        ...rawItem,
        ...(target?.runId === undefined ? {} : { runId: target.runId }),
        ...(target?.attempt === undefined ? {} : { attempt: target.attempt }),
      };
      if (item.stale) {
        items.push(item);
        continue;
      }
      const key = itemKey(item.repo, item.number);
      const prev = this.#appliedSeq.get(key);
      if (prev !== undefined && (prev.seq > seq || prev.fetchedAtMs > item.fetchedAtMs)) {
        items.push({ ...item, stale: true });
        continue;
      }
      this.#appliedSeq.set(key, { seq, fetchedAtMs: item.fetchedAtMs });
      this.#cache.set(key, { ...item });
      items.push(item);
      const res = this.#advanceFromItem(item);
      if (res.envelope !== null) envelopes.push(res.envelope);
    }
    items.sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.number - b.number));
    return { items, envelopes, cursor: this.#cursor, telemetry: this.telemetry() };
  }

  #advanceFromItem(item: ObservedItem): ObserverCursorResult {
    return this.advanceCursor({
      repo: item.repo,
      number: item.number,
      state: item.state,
      ...(item.headRefOid === undefined ? {} : { headRefOid: item.headRefOid }),
      ...(item.runId === undefined ? {} : { runId: item.runId }),
      ...(item.attempt === undefined ? {} : { attempt: item.attempt }),
      atMs: item.fetchedAtMs,
    });
  }

  #readBoardCache(
    target: ObserveTarget,
    now: number,
    preferStale: boolean,
  ): ObservedItem | undefined {
    const cached = this.#cache.get(itemKey(target.repo, target.number));
    if (cached === undefined) return undefined;
    const age = Math.max(0, now - cached.fetchedAtMs);
    if (age < this.#freshTtlMs) {
      this.#cacheHits++;
      return { ...cached, stale: false };
    }
    if (preferStale && age < this.#freshTtlMs + this.#staleTtlMs) {
      this.#staleServed++;
      return { ...cached, stale: true };
    }
    return undefined;
  }

  #decWaiter(key: string): void {
    const next = (this.#batchWaiters.get(key) ?? 0) - 1;
    if (next <= 0) this.#batchWaiters.delete(key);
    else this.#batchWaiters.set(key, next);
  }

  async #runBounded(
    batches: readonly BatchWork[],
    mode: ObserveMode,
    priority: Priority,
  ): Promise<BatchEntry[]> {
    if (batches.length === 0) return [];
    const pending = new Set<string>();
    let aborted = false;
    const cancelRemaining = () => {
      if (aborted) return;
      aborted = true;
      for (const key of pending) this.#decWaiter(key);
      pending.clear();
    };
    const jobs = batches.map((batch) => {
      const key = batchKey(batch.repo, batch.numbers);
      pending.add(key);
      this.#batchWaiters.set(key, (this.#batchWaiters.get(key) ?? 0) + 1);
      return this.#fetchBatch(
        batch.repo,
        batch.numbers,
        mode,
        priority,
        key,
        pending,
        cancelRemaining,
      );
    });
    const results: BatchEntry[] = [];
    for (const chunk of await Promise.all(jobs)) results.push(...chunk);
    return results;
  }

  async #fetchLiveBatch(
    repo: string,
    numbers: readonly number[],
    priority: Priority,
    cacheKey: string,
    bypassTtl: boolean,
  ): Promise<BatchEntry[]> {
    const [owner, name] = splitRepo(repo);
    const query = buildBatchGraphqlDocument(owner, name, numbers);
    this.#requests++;
    try {
      const response = await this.#client.graphql<ObservedItem[]>({
        repo,
        priority,
        query,
        cacheKey,
        bypassTtl,
        validate: (data, fetchedAtMs) => parseBatchNodes(repo, numbers, data, fetchedAtMs),
      });
      if (response.status === 304) this.#revalidated304++;
      const { fetchSeq, fromTtl } = response;
      return response.data.map((item) => ({ seq: fetchSeq, item, fromTtl }));
    } catch (error) {
      if (error instanceof ForgeRateLimitError) this.#rateLimitWaitMs += error.retryAfterMs;
      throw error;
    }
  }

  async #fetchBatch(
    repo: string,
    numbers: readonly number[],
    mode: ObserveMode,
    priority: Priority,
    cacheKey: string,
    pending: Set<string>,
    cancelRemaining: () => void,
  ): Promise<BatchEntry[]> {
    const bypassTtl = mode === "land-check";
    try {
      const result = (await this.#singleflight.run(
        cacheKey,
        async () => {
          await this.#semaphore.acquire();
          try {
            if ((this.#batchWaiters.get(cacheKey) ?? 0) === 0) return [];
            return await this.#fetchLiveBatch(repo, numbers, priority, cacheKey, bypassTtl);
          } catch (error) {
            // Cancel sibling unstarted batches synchronously BEFORE releasing the semaphore slot.
            cancelRemaining();
            throw error;
          } finally {
            this.#semaphore.release();
          }
        },
        bypassTtl ? { bypassTtl: true } : undefined,
      )) as BatchEntry[];
      if (bypassTtl && result.some((entry) => entry.fromTtl === true)) {
        return await this.#fetchLiveBatch(repo, numbers, priority, cacheKey, true);
      }
      return result;
    } catch (error) {
      cancelRemaining();
      if (mode === "board") {
        const fallback = this.#agedFallback(repo, numbers);
        if (fallback !== undefined) return fallback.map((item) => ({ seq: 0, item }));
      }
      throw error;
    } finally {
      if (pending.delete(cacheKey)) this.#decWaiter(cacheKey);
    }
  }

  #agedFallback(repo: string, numbers: readonly number[]): ObservedItem[] | undefined {
    const now = this.#nowMs();
    const out: ObservedItem[] = [];
    for (const num of numbers) {
      const cached = this.#cache.get(itemKey(repo, num));
      if (cached === undefined) return undefined;
      if (Math.max(0, now - cached.fetchedAtMs) >= this.#freshTtlMs + this.#staleTtlMs) {
        return undefined;
      }
      out.push({ ...cached, stale: true });
    }
    this.#staleServed += out.length;
    return out;
  }

  advanceCursor(input: CursorAdvanceInput): ObserverCursorResult {
    const key = formatObserverCursorKey({
      repo: input.repo,
      number: input.number,
      ...(input.headRefOid === undefined ? {} : { head: input.headRefOid }),
      ...(input.runId === undefined ? {} : { run: input.runId }),
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    });
    const prev = this.#cursorEntries.get(key);
    if (
      prev !== undefined &&
      prev.state === input.state &&
      prev.number === input.number &&
      prev.headRefOid === input.headRefOid &&
      prev.runId === input.runId &&
      prev.attempt === input.attempt
    ) {
      this.#dedupedPolls++;
      return { changed: false, cursor: this.#cursor, envelope: null };
    }
    this.#cursor++;
    this.#emittedEnvelopes++;
    const envelope: ObserverEnvelope = {
      cursor: this.#cursor,
      key,
      repo: input.repo,
      number: input.number,
      state: input.state,
      previousState: prev?.state,
      headRefOid: input.headRefOid,
      runId: input.runId,
      attempt: input.attempt,
      atMs: input.atMs ?? this.#nowMs(),
      requiresResponse: false,
      requestsWork: false,
    };
    this.#cursorEntries.set(key, envelope);
    return { changed: true, cursor: this.#cursor, envelope };
  }

  getCursor(key?: string): { cursor: number; entry: ObserverEnvelope | null } {
    return {
      cursor: this.#cursor,
      entry: key === undefined ? null : (this.#cursorEntries.get(key) ?? null),
    };
  }

  cachedPullRequests(repo?: string): CachedPrEntry[] {
    const out: CachedPrEntry[] = [];
    for (const item of this.#cache.values()) {
      if (item.kind !== "pull_request") continue;
      if (repo !== undefined && item.repo !== repo) continue;
      out.push({
        repo: item.repo,
        number: item.number,
        state: item.state,
        ...(item.headRefOid === undefined ? {} : { headRefOid: item.headRefOid }),
        ...(item.baseRefName === undefined ? {} : { baseRefName: item.baseRefName }),
        files: item.files ?? [],
        ...(item.filesTruncated === true ? { filesTruncated: true } : {}),
        ...(item.renamesKnown === undefined ? {} : { renamesKnown: item.renamesKnown }),
      });
    }
    return out;
  }

  detectOverlaps(repo?: string): PrOverlapReport {
    return detectPrOverlaps(this.cachedPullRequests(repo));
  }

  telemetry(): ObserverTelemetry {
    return {
      requests: this.#requests,
      cacheHits: this.#cacheHits,
      staleServed: this.#staleServed,
      revalidated304: this.#revalidated304,
      rateLimitWaitMs: this.#rateLimitWaitMs,
      emittedEnvelopes: this.#emittedEnvelopes,
      dedupedPolls: this.#dedupedPolls,
      cursor: this.#cursor,
    };
  }
}
