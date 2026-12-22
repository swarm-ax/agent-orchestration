import {
  abortObservation,
  BatchCancelledError,
  BatchSemaphore,
  buildBatchedRepoQuery,
  buildBatchGraphqlDocument,
  buildCursorEnvelope,
  collectCachedPullRequests,
  FlightTelemetryDedup,
  formatObserverCursorKey,
  isAborted,
  parseBatchNodes,
  partitionObserveTargets,
  splitRepo,
  validateObserverConfig,
  type BatchEntry,
  type BatchObserverOptions,
  type BatchResult,
  type BatchWork,
  type CursorAdvanceInput,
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
import { abortReason, onAbort, Singleflight } from "./singleflight.ts";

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

const batchKey = (repo: string, numbers: readonly number[]) => `batch:${repo}:${numbers.join(",")}`;

function itemKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

const withTarget = (item: ObservedItem, target: ObserveTarget | undefined): ObservedItem => ({
  ...item,
  ...(target?.runId === undefined ? {} : { runId: target.runId }),
  ...(target?.attempt === undefined ? {} : { attempt: target.attempt }),
});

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
    const { batches } = partitionObserveTargets(targets, this.#maxBatchSize, (target) =>
      mode === "board" ? this.#readBoardCache(target, now, preferStale) : undefined,
    );
    const envelopes: ObserverEnvelope[] = [];
    const targetMeta = new Map<string, ObserveTarget>();
    for (const target of targets) targetMeta.set(itemKey(target.repo, target.number), target);
    const { entries, read } = await this.#runBounded(batches, mode, priority, options);
    // Checked once nothing is awaited any more, so no path answers a caller that left (R1, A1).
    options.signal?.throwIfAborted();
    if (mode === "land-check") options.deadline?.throwIfAborted(); // never answers late (R2)
    for (const { seq, item: rawItem } of entries) {
      const item = withTarget(rawItem, targetMeta.get(itemKey(rawItem.repo, rawItem.number)));
      const key = itemKey(item.repo, item.number);
      const prev = this.#appliedSeq.get(key);
      if (prev !== undefined && (prev.seq > seq || prev.fetchedAtMs > item.fetchedAtMs)) continue;
      this.#appliedSeq.set(key, { seq, fetchedAtMs: item.fetchedAtMs });
      this.#cache.set(key, { ...item });
      const res = this.#advanceFromItem(item);
      if (res.envelope !== null) envelopes.push(res.envelope);
    }
    // R6: each ref gets the newest observation known now, by its age now; a ref whose read
    // answered is never answered from before that read (a deleted ref stays missing).
    const items: ObservedItem[] = [];
    for (const [key, target] of targetMeta) {
      const item = this.known(target.repo, target.number, read.get(key));
      if (item === undefined) continue;
      if (item.stale) this.#staleServed++;
      items.push(withTarget(item, target));
    }
    items.sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.number - b.number));
    return { items, envelopes, cursor: this.#cursor, telemetry: this.telemetry() };
  }

  /** The newest observation of `repo#number` unless older than `sinceMs`, stale from freshTtlMs
   * old and gone past the stale window (R6). */
  known(repo: string, number: number, sinceMs = -Infinity): ObservedItem | undefined {
    const cached = this.#cache.get(itemKey(repo, number));
    if (cached === undefined || cached.fetchedAtMs < sinceMs) return undefined;
    const age = Math.max(0, this.#nowMs() - cached.fetchedAtMs);
    if (age >= this.#freshTtlMs + this.#staleTtlMs) return undefined;
    return { ...cached, stale: age >= this.#freshTtlMs };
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
    return preferStale && age < this.#freshTtlMs + this.#staleTtlMs ? cached : undefined;
  }

  async #runBounded(
    batches: readonly BatchWork[],
    mode: ObserveMode,
    priority: Priority,
    { signal, deadline }: ObserveOptions,
  ): Promise<{ entries: BatchEntry[]; read: Map<string, number> }> {
    if (signal?.aborted === true) throw abortReason(signal);
    const read = new Map<string, number>(); // each ref whose read answered, and when
    if (batches.length === 0) return { entries: [], read };
    const ctx: ObservationContext = { mode, abort: new AbortController() };
    // Both abort reactions, immune to other listeners on the caller's signals (R3-3), are
    // released when the call settles.
    const releases = [signal, deadline].map((source) => {
      const stop = () => abortObservation(ctx, abortReason(source));
      if (source?.aborted === true) stop();
      return onAbort(source, stop);
    });
    // Board answers past a failed batch or its deadline with what it knows (R3); the caller's own
    // abort rejects.
    const keep = (error: unknown): BatchEntry[] => {
      if (signal?.aborted === true) throw abortReason(signal);
      if (mode !== "board") throw error;
      return [];
    };
    const jobs = batches.map(({ repo, numbers }) =>
      this.#fetchBatch(repo, numbers, ctx, priority, batchKey(repo, numbers)).then((entries) => {
        const atMs = entries[0]?.item.fetchedAtMs ?? this.#nowMs();
        for (const number of numbers) read.set(itemKey(repo, number), atMs);
        return entries;
      }, keep),
    );
    const entries = (
      await Promise.all(jobs).finally(() => releases.forEach((release) => release()))
    ).flat();
    return { entries, read };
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

  /** Readers join the Singleflight entry for `key`, shared with every other observer on it. */
  #runFlight(
    key: string,
    ctx: ObservationContext,
    repo: string,
    numbers: readonly number[],
    priority: Priority,
    cacheKey: string,
    bypassTtl: boolean,
  ): Promise<BatchResult> {
    // A failed read fails each land-check on it before its slot frees, so that land-check's
    // queued batches are never sent; board calls keep their other batches.
    const onFail = (error: unknown) => {
      if (ctx.mode === "land-check") abortObservation(ctx, error);
    };
    return this.#singleflight.run(
      key,
      async (flight) => {
        await this.#semaphore.acquire();
        try {
          const { signal } = flight;
          if (signal.aborted) throw new BatchCancelledError(); // every reader left while it queued
          return await this.#fetchLiveBatch(repo, numbers, priority, cacheKey, bypassTtl, signal);
        } catch (error) {
          if (!(error instanceof BatchCancelledError)) flight.fail(error);
          throw error;
        } finally {
          this.#semaphore.release();
        }
      },
      { bypassTtl, signal: ctx.abort.signal, onFail },
    ) as Promise<BatchResult>;
  }

  async #fetchBatch(
    repo: string,
    numbers: readonly number[],
    ctx: ObservationContext,
    priority: Priority,
    cacheKey: string,
  ): Promise<readonly BatchEntry[]> {
    const bypassTtl = ctx.mode === "land-check";
    // A reader never sees BatchCancelledError: a read is cancelled only once all its readers left.
    if (isAborted(ctx)) throw abortReason(ctx.abort.signal);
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
        if (isAborted(ctx)) throw abortReason(ctx.abort.signal);
        return (
          await this.#runFlight(`live:${cacheKey}`, ctx, repo, numbers, priority, cacheKey, true)
        ).entries;
      }
      return result.entries;
    } catch (error) {
      if (ctx.mode === "land-check") abortObservation(ctx, error);
      throw error;
    }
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
