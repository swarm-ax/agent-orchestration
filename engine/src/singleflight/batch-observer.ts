import {
  abortObservation,
  abortUnrecoverableWaiters,
  BatchCancelledError,
  BatchSemaphore,
  buildAgedFallback,
  buildBatchedRepoQuery,
  buildBatchGraphqlDocument,
  buildCursorEnvelope,
  collectCachedPullRequests,
  FlightTelemetryDedup,
  formatObserverCursorKey,
  hasAgedCache,
  isAborted,
  parseBatchNodes,
  partitionObserveTargets,
  splitRepo,
  validateObserverConfig,
  type BatchEntry,
  type BatchFlight,
  type BatchObserverOptions,
  type BatchResult,
  type BatchWork,
  type CursorAdvanceInput,
  type ForgeSignal,
  type ObservationContext,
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
  type ForgeSignal,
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
  readonly #batchFlights = new Map<string, BatchFlight>();
  readonly #telemetryDedup = new FlightTelemetryDedup();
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
    validateObserverConfig(
      this.#maxBatchSize,
      this.#maxConcurrency,
      this.#freshTtlMs,
      this.#staleTtlMs,
    );
    this.#semaphore = new BatchSemaphore(this.#maxConcurrency);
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
    const { fetched, forge } = await this.#runBounded(batches, mode, priority, options.signal);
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
    return { items, forge, envelopes, cursor: this.#cursor, telemetry: this.telemetry() };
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

  async #runBounded(
    batches: readonly BatchWork[],
    mode: ObserveMode,
    priority: Priority,
    signal: AbortSignal | undefined,
  ): Promise<{ fetched: BatchEntry[]; forge: ForgeSignal | undefined }> {
    if (batches.length === 0) return { fetched: [], forge: undefined };
    const ctx: ObservationContext = {
      mode,
      aborted: false,
      forge: undefined,
      flights: new Set(),
      canRecover: (repo, numbers) => this.#hasAgedCache(repo, numbers),
    };
    const jobs = batches.map((batch) =>
      this.#fetchBatch(
        batch.repo,
        batch.numbers,
        ctx,
        priority,
        batchKey(batch.repo, batch.numbers),
      ),
    );
    const stop = () => abortObservation(ctx);
    if (signal?.aborted === true) stop();
    signal?.addEventListener("abort", stop, { once: true });
    const results: BatchEntry[] = [];
    try {
      for (const chunk of await Promise.all(jobs)) results.push(...chunk);
    } finally {
      signal?.removeEventListener("abort", stop);
    }
    return { fetched: results, forge: ctx.forge };
  }

  async #fetchLiveBatch(
    repo: string,
    numbers: readonly number[],
    priority: Priority,
    cacheKey: string,
    bypassTtl: boolean,
    signal: AbortSignal,
  ): Promise<BatchResult> {
    const [owner, name] = splitRepo(repo);
    const query = buildBatchGraphqlDocument(owner, name, numbers);
    try {
      const response = await this.#client.graphql<ObservedItem[]>({
        repo,
        priority,
        query,
        cacheKey,
        bypassTtl,
        signal,
        validate: (data, fetchedAtMs) => parseBatchNodes(repo, numbers, data, fetchedAtMs),
      });
      if (!response.fromTtl && this.#telemetryDedup.seenSeq(response.fetchSeq)) this.#requests++;
      if (response.status === 304) this.#revalidated304++;
      const entries = response.data.map((item) => ({ seq: response.fetchSeq, item }));
      return { entries, fromTtl: response.fromTtl };
    } catch (error) {
      if (!(error instanceof BatchCancelledError) && this.#telemetryDedup.seenError(error)) {
        this.#requests++;
        if (error instanceof ForgeRateLimitError) this.#rateLimitWaitMs += error.retryAfterMs;
      }
      throw error;
    }
  }

  #joinFlight(key: string, ctx: ObservationContext): BatchFlight {
    let flight = this.#batchFlights.get(key);
    if (flight === undefined) {
      flight = { key, waiters: new Set(), hadAbort: false, abort: new AbortController() };
      this.#batchFlights.set(key, flight);
    }
    flight.waiters.add(ctx);
    ctx.flights.add(flight);
    return flight;
  }

  async #runFlight(
    key: string,
    ctx: ObservationContext,
    repo: string,
    numbers: readonly number[],
    priority: Priority,
    cacheKey: string,
    bypassTtl: boolean,
  ): Promise<BatchResult> {
    const flight = this.#joinFlight(key, ctx);
    try {
      return (await this.#singleflight.run(
        key,
        async () => {
          await this.#semaphore.acquire();
          try {
            if (flight.hadAbort && flight.waiters.size === 0) throw new BatchCancelledError();
            const { signal } = flight.abort;
            return await this.#fetchLiveBatch(repo, numbers, priority, cacheKey, bypassTtl, signal);
          } catch (error) {
            if (!(error instanceof BatchCancelledError)) {
              abortUnrecoverableWaiters(flight, repo, numbers);
            }
            throw error;
          } finally {
            if (this.#batchFlights.get(key) === flight) this.#batchFlights.delete(key);
            this.#semaphore.release();
          }
        },
        bypassTtl ? { bypassTtl: true } : undefined,
      )) as BatchResult;
    } finally {
      flight.waiters.delete(ctx);
      ctx.flights.delete(flight);
    }
  }

  async #fetchBatch(
    repo: string,
    numbers: readonly number[],
    ctx: ObservationContext,
    priority: Priority,
    cacheKey: string,
  ): Promise<readonly BatchEntry[]> {
    const bypassTtl = ctx.mode === "land-check";
    for (;;) {
      if (isAborted(ctx)) throw new BatchCancelledError();
      try {
        const result = await this.#runFlight(
          cacheKey,
          ctx,
          repo,
          numbers,
          priority,
          cacheKey,
          bypassTtl,
        );
        if (bypassTtl && result.fromTtl) {
          if (isAborted(ctx)) throw new BatchCancelledError();
          const live = `live:${cacheKey}`;
          const fresh = await this.#runFlight(live, ctx, repo, numbers, priority, cacheKey, true);
          ctx.forge ??= { rateLimited: false, source: fresh };
          return fresh.entries;
        }
        if (!result.fromTtl) ctx.forge ??= { rateLimited: false, source: result };
        return result.entries;
      } catch (error) {
        if (error instanceof BatchCancelledError) {
          if (!isAborted(ctx)) continue;
          throw error;
        }
        if (ctx.mode === "board") {
          const fallback = this.#agedFallback(repo, numbers);
          if (fallback !== undefined && error instanceof ForgeRateLimitError)
            ctx.forge = { rateLimited: true, source: error };
          if (fallback !== undefined) return fallback.map((item) => ({ seq: 0, item }));
        }
        if (ctx.mode === "land-check" || !ctx.canRecover(repo, numbers)) abortObservation(ctx);
        throw error;
      }
    }
  }

  #hasAgedCache(repo: string, numbers: readonly number[]): boolean {
    return hasAgedCache(
      this.#cache,
      repo,
      numbers,
      this.#nowMs(),
      this.#freshTtlMs + this.#staleTtlMs,
    );
  }

  #agedFallback(repo: string, numbers: readonly number[]): ObservedItem[] | undefined {
    const out = buildAgedFallback(
      this.#cache,
      repo,
      numbers,
      this.#nowMs(),
      this.#freshTtlMs + this.#staleTtlMs,
    );
    if (out !== undefined) this.#staleServed += out.length;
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
    const envelope = buildCursorEnvelope(
      this.#cursor,
      key,
      input,
      prev?.state,
      input.atMs ?? this.#nowMs(),
    );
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
    return collectCachedPullRequests(this.#cache, repo);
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
