import {
  buildBatchedRepoQuery,
  buildBatchGraphqlDocument,
  formatObserverCursorKey,
  parseBatchNodes,
  splitRepo,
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

type BatchWork = { repo: string; numbers: number[]; meta: Map<number, ObserveTarget> };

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
  readonly #waiters: (() => void)[] = [];
  #active = 0;
  #nextSeq = 0;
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
    const { items, batches } = this.#partitionTargets(targets, mode, now, preferStale);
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

  #partitionTargets(
    targets: readonly ObserveTarget[],
    mode: ObserveMode,
    now: number,
    preferStale: boolean,
  ): { items: ObservedItem[]; batches: BatchWork[] } {
    const byRepo = new Map<string, Map<number, ObserveTarget>>();
    const items: ObservedItem[] = [];
    for (const target of targets) {
      const hit = mode === "board" ? this.#readBoardCache(target, now, preferStale) : undefined;
      if (hit !== undefined) {
        items.push(hit);
        continue;
      }
      let repoMap = byRepo.get(target.repo);
      if (repoMap === undefined) {
        repoMap = new Map();
        byRepo.set(target.repo, repoMap);
      }
      repoMap.set(target.number, target);
    }
    const batches: BatchWork[] = [];
    for (const repo of [...byRepo.keys()].sort()) {
      const repoMap = byRepo.get(repo);
      if (repoMap === undefined) continue;
      const sorted = [...repoMap.keys()].sort((a, b) => a - b);
      for (let i = 0; i < sorted.length; i += this.#maxBatchSize) {
        batches.push({ repo, numbers: sorted.slice(i, i + this.#maxBatchSize), meta: repoMap });
      }
    }
    return { items, batches };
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

  async #acquireSlot(): Promise<void> {
    if (this.#active < this.#maxConcurrency) {
      this.#active++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  #releaseSlot(): void {
    const next = this.#waiters.shift();
    if (next !== undefined) {
      next();
      return;
    }
    this.#active--;
  }

  async #runBounded(
    batches: readonly BatchWork[],
    mode: ObserveMode,
    priority: Priority,
  ): Promise<{ seq: number; item: ObservedItem }[]> {
    if (batches.length === 0) return [];
    const results: { seq: number; item: ObservedItem }[] = [];
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < batches.length) {
        const batch = batches[nextIndex++];
        if (batch === undefined) continue;
        await this.#acquireSlot();
        try {
          const seq = ++this.#nextSeq;
          const chunk = await this.#fetchBatch(batch.repo, batch.numbers, mode, priority);
          for (const item of chunk) results.push({ seq, item });
        } finally {
          this.#releaseSlot();
        }
      }
    };
    const count = Math.min(this.#maxConcurrency, batches.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
    return results;
  }

  async #fetchBatch(
    repo: string,
    numbers: readonly number[],
    mode: ObserveMode,
    priority: Priority,
  ): Promise<ObservedItem[]> {
    const [owner, name] = splitRepo(repo);
    const query = buildBatchGraphqlDocument(owner, name, numbers);
    const cacheKey = `batch:${repo}:${numbers.join(",")}`;
    const bypassTtl = mode === "land-check";
    return this.#singleflight.run(
      `${mode}:${cacheKey}`,
      async () => {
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
          return response.data;
        } catch (error) {
          if (error instanceof ForgeRateLimitError) this.#rateLimitWaitMs += error.retryAfterMs;
          if (mode === "board") {
            const fallback = this.#agedFallback(repo, numbers);
            if (fallback !== undefined) return fallback;
          }
          throw error;
        }
      },
      bypassTtl ? { bypassTtl: true } : undefined,
    ) as Promise<ObservedItem[]>;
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
