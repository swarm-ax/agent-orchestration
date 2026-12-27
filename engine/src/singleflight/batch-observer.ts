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
import type { BurstShaper, Priority, ShaperTask } from "./burst-shaper.ts";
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

/** The forge's data with the recipient's own run metadata only, never another caller's (R3B-1). */
const withTarget = (
  { runId: _run, attempt: _attempt, ...data }: ObservedItem,
  target: ObserveTarget | undefined,
): ObservedItem => ({
  ...data,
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
  readonly #shaper: BurstShaper<ShaperTask> | undefined;
  readonly #onForge: (repo: string, rateLimited: boolean) => void;
  /** Per ref, the forge answer it holds: its read's send order and time (O1), present in #cache
   * or absent (O2). Seeds stand apart: a seed never replaces or becomes a forge answer (O7). */
  readonly #order = new Map<string, { readonly seq: number; readonly atMs: number }>();
  readonly #cache = new Map<string, ObservedItem>();
  readonly #seeds = new Map<string, ObservedItem>();
  /** Refs whose present forge answer no call has delivered yet: the next one announces it (E2). */
  readonly #unannounced = new Set<string>();
  #floor = 0; // reads sent up to this one are ignored: some ref forgot its order (O6)
  #sweptAtMs = -Infinity;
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
    this.#onForge = options.onForge ?? (() => {});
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
      this.#seeds.set(itemKey(entry.repo, entry.number), withTarget(entry, undefined));
    }
  }

  async observe(
    targets: readonly ObserveTarget[],
    options: ObserveOptions = {},
  ): Promise<ObserveResult> {
    const mode = options.mode ?? "board";
    const priority = options.priority ?? (mode === "land-check" ? "P0" : "P2");
    const now = this.#nowMs();
    this.#sweep(now);
    const rateLimited = this.#shaper !== undefined && this.#shaper.stats().retryAtMs > now;
    const preferStale = mode === "board" && (options.busy === true || rateLimited);
    const { batches } = partitionObserveTargets(targets, this.#maxBatchSize, (target) =>
      mode === "board" ? this.#readBoardCache(target, now, preferStale) : undefined,
    );
    const envelopes: ObserverEnvelope[] = [];
    const targetMeta = new Map<string, ObserveTarget>();
    for (const target of targets) targetMeta.set(itemKey(target.repo, target.number), target);
    const answered = new Set<string>(); // the refs this call's own reads answered
    // O4: each answer is recorded as it arrives, whatever then happens to this call.
    const record = (
      repo: string,
      numbers: readonly number[],
      { seq, atMs, items }: BatchResult,
    ) => {
      const found = new Map(items.map((item) => [item.number, item]));
      for (const number of numbers) {
        const key = itemKey(repo, number);
        answered.add(key);
        if (seq <= this.#floor || (this.#order.get(key)?.seq ?? 0) >= seq) continue; // O1, O6
        this.#order.set(key, { seq, atMs });
        this.#seeds.delete(key); // the forge answer supersedes every earlier seed (O7)
        const item = found.get(number);
        if (item === undefined) this.#cache.delete(key); // absent: nothing older comes back (O2)
        else this.#cache.set(key, withTarget(item, undefined));
        if (item === undefined) this.#unannounced.delete(key);
        else this.#unannounced.add(key);
      }
    };
    await this.#runBounded(batches, mode, priority, options, record);
    // Checked once nothing is awaited any more, so no path answers a caller that left (R1, A1).
    options.signal?.throwIfAborted();
    if (mode === "land-check") options.deadline?.throwIfAborted(); // never answers late (R2)
    // R6, O5: each ref gets the newest observation known now, by its age now. Every row is built
    // at one delivery time before any announcement is consumed or the cursor moves (F2).
    const at = this.#nowMs();
    const rows = [...targetMeta].flatMap(([key, target]) => {
      const { item, answer } = this.#known(key, at);
      return item ? [{ key, item: withTarget(item, target), answer }] : [];
    });
    const items: ObservedItem[] = [];
    for (const { key, item, answer } of rows) {
      if (item.stale) this.#staleServed++;
      items.push(item);
      // E1, E2: only a forge answer is an event, in a call that delivers it, once per caller key.
      if (!answer || !(this.#unannounced.delete(key) || answered.has(key))) continue;
      const { envelope } = this.#advanceFromItem(item);
      if (envelope !== null) envelopes.push(envelope);
    }
    items.sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.number - b.number));
    return { items, envelopes, cursor: this.#cursor, telemetry: this.telemetry() };
  }

  /** The newest observation of `repo#number`, stale from freshTtlMs old and gone past the stale
   * window (R6); none once the forge answered it absent (O2). */
  known(repo: string, number: number): ObservedItem | undefined {
    return this.#known(itemKey(repo, number), this.#nowMs()).item;
  }

  /** How many refs the observer keeps order or announcement state for (R3C-2). */
  retainedRefs(): number {
    return this.#order.size + this.#unannounced.size;
  }

  /** #current aged at `now` (R6): what delivery and known() report. */
  #known(key: string, now: number): { item: ObservedItem | undefined; answer: boolean } {
    const { item, answer } = this.#current(key, now);
    const age = item === undefined ? Infinity : Math.max(0, now - item.fetchedAtMs);
    if (item === undefined || age >= this.#freshTtlMs + this.#staleTtlMs)
      return { item: undefined, answer };
    return { item: { ...item, stale: age >= this.#freshTtlMs }, answer };
  }

  /** The one selection per ref, for delivery, known() and overlaps (F1): the forge answer while
   * it is in the stale window (absent hides any seed), else the seed (always newer than the
   * last answer, which discards older seeds), else the expired answer. */
  #current(key: string, now: number): { item: ObservedItem | undefined; answer: boolean } {
    const order = this.#order.get(key);
    if (order !== undefined && now - order.atMs < this.#freshTtlMs + this.#staleTtlMs)
      return { item: this.#cache.get(key), answer: true };
    return { item: this.#seeds.get(key) ?? this.#cache.get(key), answer: false };
  }

  /** Forgets, at most once per fresh TTL, what no call can deliver any more: announcements of
   * answers past the stale window, and the order of absences past it (O6, R3C-2). */
  #sweep(now: number): void {
    if (now - this.#sweptAtMs < this.#freshTtlMs) return;
    this.#sweptAtMs = now;
    for (const ordered of this.#order) {
      const [key, { seq, atMs }] = ordered;
      if (now - atMs < this.#freshTtlMs + this.#staleTtlMs) continue;
      this.#unannounced.delete(key);
      if (this.#cache.has(key)) continue; // a present answer keeps its order, as the cache its value
      this.#order.delete(key);
      this.#floor = Math.max(this.#floor, seq);
    }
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
    const cached = this.#current(itemKey(target.repo, target.number), now).item;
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
    record: (repo: string, numbers: readonly number[], result: BatchResult) => void,
  ): Promise<void> {
    if (signal?.aborted === true) throw abortReason(signal);
    if (batches.length === 0) return;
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
    const keep = (error: unknown): void => {
      if (signal?.aborted === true) throw abortReason(signal);
      if (mode !== "board") throw error;
    };
    const jobs = batches.map(({ repo, numbers }) =>
      this.#fetchBatch(repo, numbers, ctx, priority, batchKey(repo, numbers)).then(
        (result) => record(repo, numbers, result),
        keep,
      ),
    );
    await Promise.all(jobs).finally(() => releases.forEach((release) => release()));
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
      // fetchSeq names one HTTP request: count it once, also when batch: and live: share it.
      if (!response.fromTtl && this.#telemetryDedup.seenSeq(response.fetchSeq)) {
        this.#requests++;
        this.#onForge(repo, false);
      }
      if (response.status === 304) this.#revalidated304++;
      const { fetchSeq: seq, fetchedAtMs: atMs, data: items, fromTtl } = response;
      return { seq, atMs, items, fromTtl };
    } catch (error) {
      if (!(error instanceof BatchCancelledError) && this.#telemetryDedup.seenError(error)) {
        this.#requests++;
        if (error instanceof ForgeRateLimitError) this.#rateLimitWaitMs += error.retryAfterMs;
        if (error instanceof ForgeRateLimitError) this.#onForge(repo, true);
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
  ): Promise<BatchResult> {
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
        return await this.#runFlight(
          `live:${cacheKey}`,
          ctx,
          repo,
          numbers,
          priority,
          cacheKey,
          true,
        );
      }
      return result;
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
  /** Each ref's selection (#current), whatever its age: overlaps need no API call (F1). */
  cachedPullRequests(repo?: string): CachedPrEntry[] {
    const now = this.#nowMs();
    const selected = new Map<string, ObservedItem>();
    for (const key of new Set([...this.#seeds.keys(), ...this.#cache.keys()])) {
      const { item } = this.#current(key, now);
      if (item) selected.set(key, item);
    }
    return collectCachedPullRequests(selected, repo);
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
