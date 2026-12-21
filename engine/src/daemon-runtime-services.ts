import { Buffer } from "node:buffer";

import { FleetRuntime } from "./fleet/runtime.ts";
import {
  BatchObserver,
  BurstShaper,
  detectPrOverlaps,
  EtagCache,
  ForgeClient,
  Singleflight,
  type CachedPrEntry,
  type CursorAdvanceInput,
  type ObserverCursorResult,
  type ObserverEnvelope,
  type PrOverlapReport,
} from "./singleflight/entry.ts";
import {
  assertNonEmptyText,
  assertNonNegativeInt,
  clearEffortCeiling,
  getActiveEffortCeiling,
  getEtagEntry,
  listActiveEffortCeilings,
  openStateStore,
  putEtagEntry,
  readCount,
  readText,
  recordEffortCeiling,
  sqliteCode,
  type EffortCeiling,
  type EtagEntry,
  type PutEtagEntryInput,
  type StateStore,
} from "./state-store/entry.ts";
import {
  AmbientProbeScheduler,
  evaluateCleanLand,
  evaluatePreBriefReview,
  WakeupCoalescer,
  type AmbientProbeState,
  type WakeupBatch,
  type WakeupEvent,
} from "./wakeup/entry.ts";

const capacity = 256;
// Wakeup state is isolated per targetThreadId. Omitted ids share this key; a symbol cannot
// collide with any thread id string.
const defaultWakeupThread = Symbol("default-wakeup-thread");

interface WakeupBucket {
  readonly coalescer: WakeupCoalescer;
  readonly pending: Set<string>;
  readonly groups: Set<string>;
}
// The local adapter stores the full persistence record, including its original validator.
const memoryEtag = { etag: '"entry"' };

export class DaemonRuntimeServices {
  readonly burstShaper = new BurstShaper({ capacity: 16, maxRate: 16 });
  readonly observer: BatchObserver;
  readonly evaluateCleanLand = evaluateCleanLand;
  readonly evaluatePreBriefReview = evaluatePreBriefReview;
  readonly fleet: FleetRuntime;
  // Budget from fleet/config.ts (136 burst, 16 req/s): 100 cold repos finish within 5 s.
  readonly #observerShaper: BurstShaper<() => void>;
  readonly #singleflight = new Singleflight<unknown>();
  readonly #wakeups = new Map<string | symbol, WakeupBucket>();
  readonly #probe = new AmbientProbeScheduler<unknown>({ maxEntries: capacity });
  readonly #probeKeys = new Map<string, number>();
  readonly #etags = new EtagCache<PutEtagEntryInput | undefined>({ maxEntries: capacity });
  readonly #ceilings = new Map<string, EffortCeiling>();
  readonly #injectedStore: StateStore | undefined;
  #ownedStore: StateStore | undefined;
  #statePath: string | undefined;
  #closed = false;
  #inFlight = 0;
  #requests = 0;
  #loads = 0;

  constructor(injectedStore?: StateStore, statePath?: string, fleet = new FleetRuntime()) {
    this.#injectedStore = injectedStore;
    this.#statePath = statePath;
    this.fleet = fleet;
    this.#observerShaper = fleet.observerShaper();
    this.observer = new BatchObserver({
      client: new ForgeClient({ shaper: this.#observerShaper }),
      shaper: this.#observerShaper,
    });
  }

  #store(): StateStore | undefined {
    const path = this.#statePath;
    if (this.#closed) throw new Error("Daemon runtime services are closed");
    if (this.#injectedStore !== undefined) return this.#injectedStore;
    if (path !== undefined && path !== "") {
      try {
        this.#ownedStore = openStateStore(path, { busyTimeoutMs: 50 });
        this.#statePath = undefined;
      } catch (error) {
        // Retry a busy store on the next use. Other open failures leave services in memory.
        if (sqliteCode(error) !== 5) this.#statePath = undefined;
      }
    }
    return this.#ownedStore;
  }

  close(): void {
    this.#closed = true;
    const store = this.#ownedStore;
    this.#ownedStore = undefined;
    store?.close();
  }

  // Callers scope keys to the representation and authorization context.
  lookup(key: string, load: () => unknown): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("Daemon runtime services are closed"));
    this.#requests++;
    return this.#singleflight.run(key, async () => {
      this.#loads++;
      this.#inFlight++;
      try {
        return await load();
      } finally {
        this.#inFlight--;
      }
    });
  }

  // Buckets are created on demand and dropped once idle (nothing pending, no expected group),
  // so the map holds only threads with live state and never exceeds `capacity`. When a new
  // thread would exceed it, the least recently recorded/expected bucket is evicted.
  #withWakeup<T>(thread: string | undefined, use: (bucket: WakeupBucket) => T): T {
    const key = thread ?? defaultWakeupThread;
    let bucket = this.#wakeups.get(key);
    this.#wakeups.delete(key);
    if (bucket === undefined) {
      if (this.#wakeups.size >= capacity) {
        const oldest = this.#wakeups.keys().next();
        if (oldest.done !== true) this.#wakeups.delete(oldest.value);
      }
      bucket = {
        coalescer: new WakeupCoalescer({ maxGroups: capacity }),
        pending: new Set(),
        groups: new Set(),
      };
    }
    this.#wakeups.set(key, bucket);
    try {
      return use(bucket);
    } finally {
      this.#dropIdleWakeup(key, bucket);
    }
  }

  #dropIdleWakeup(key: string | symbol, bucket: WakeupBucket): void {
    if (bucket.pending.size === 0 && bucket.groups.size === 0 && this.#wakeups.get(key) === bucket)
      this.#wakeups.delete(key);
  }

  recordWakeupEvent(event: WakeupEvent, targetThreadId?: string): WakeupBatch | undefined {
    return this.#withWakeup(targetThreadId, ({ coalescer, pending, groups }) => {
      const batch = coalescer.push(event);
      if (batch === undefined) pending.add(event.id);
      else pending.clear();
      if (batch?.reason === "group-complete" && event.expectedGroup !== undefined)
        groups.delete(event.expectedGroup);
      return batch;
    });
  }

  pollWakeups(nowMs: number, targetThreadId?: string): WakeupBatch | undefined {
    const key = targetThreadId ?? defaultWakeupThread;
    const bucket = this.#wakeups.get(key);
    if (bucket === undefined) return undefined;
    const batch = bucket.coalescer.poll(nowMs);
    if (batch !== undefined) bucket.pending.clear();
    this.#dropIdleWakeup(key, bucket);
    return batch;
  }

  expectWakeupGroup(group: string, ids: Iterable<string>, targetThreadId?: string): void {
    this.#withWakeup(targetThreadId, ({ coalescer, groups }) => {
      coalescer.expectGroup(group, ids);
      groups.add(group);
      if (groups.size > capacity) {
        const oldest = groups.values().next();
        if (oldest.done !== true) groups.delete(oldest.value);
      }
    });
  }

  cancelWakeupGroup(group: string, targetThreadId?: string): boolean {
    const key = targetThreadId ?? defaultWakeupThread;
    const bucket = this.#wakeups.get(key);
    if (bucket === undefined) return false;
    const cancelled = bucket.coalescer.cancelGroup(group);
    bucket.groups.delete(group);
    this.#dropIdleWakeup(key, bucket);
    return cancelled;
  }

  getProbeState(key: string, nowMs: number): AmbientProbeState<unknown> {
    return this.#probe.getState(key, nowMs);
  }
  markProbeExhausted(key: string, nowMs: number): void {
    this.#probe.markExhausted(key, nowMs);
    this.#trackProbeKey(key, nowMs);
  }
  recordProbeSuccess(key: string, value: unknown, nowMs: number): void {
    this.#probe.recordSuccess(key, value, nowMs);
    this.#trackProbeKey(key, nowMs);
  }
  recordProbeFailure(key: string, error: unknown, nowMs: number): void {
    this.#probe.recordFailure(key, error, nowMs);
    this.#trackProbeKey(key, nowMs);
  }

  // Mirror the scheduler's timestamp eviction so status needs no probe payloads.
  #trackProbeKey(key: string, nowMs: number): void {
    this.#probeKeys.set(key, nowMs);
    if (this.#probeKeys.size <= capacity) return;
    let oldest: string | undefined;
    let oldestAt = Infinity;
    for (const [candidate, at] of this.#probeKeys) {
      if (at >= oldestAt) continue;
      oldest = candidate;
      oldestAt = at;
    }
    if (oldest !== undefined) this.#probeKeys.delete(oldest);
  }
  getEtag(key: string, nowMs: number): EtagEntry | undefined {
    const store = this.#store();
    if (store !== undefined) return getEtagEntry(store, key, nowMs);
    assertNonEmptyText(key, "cacheKey");
    assertNonNegativeInt(nowMs, "nowMs");
    const cached = this.#etags.applyResponse(key, 304, {}, undefined);
    if (cached.kind !== "revalidated" || cached.body === undefined) return undefined;
    const entry = cached.body;
    return { ...entry, stale: entry.expiresAtMs !== null && nowMs >= entry.expiresAtMs };
  }
  putEtag(entry: PutEtagEntryInput): void {
    const store = this.#store();
    if (store !== undefined) {
      putEtagEntry(store, entry, { maxEntries: capacity });
      return;
    }
    assertNonEmptyText(entry.cacheKey, "cacheKey");
    assertNonEmptyText(entry.etag, "etag");
    readText(entry.body, "body");
    assertNonNegativeInt(entry.fetchedAtMs, "fetchedAtMs");
    assertNonNegativeInt(entry.updatedAtMs, "updatedAtMs");
    if (entry.expiresAtMs !== null) assertNonNegativeInt(entry.expiresAtMs, "expiresAtMs");
    this.#etags.applyResponse(entry.cacheKey, 200, memoryEtag, { ...entry });
  }

  getEffortCeiling(scopeKey: string, nowMs: number): EffortCeiling | undefined {
    const store = this.#store();
    if (store !== undefined) return getActiveEffortCeiling(store, scopeKey, nowMs);
    assertNonEmptyText(scopeKey, "scopeKey");
    assertNonNegativeInt(nowMs, "nowMs");
    const entry = this.#ceilings.get(scopeKey);
    return entry !== undefined && entry.expiresAtMs > nowMs ? { ...entry } : undefined;
  }

  listEffortCeilings(nowMs: number): EffortCeiling[] {
    const store = this.#store();
    if (store !== undefined) return listActiveEffortCeilings(store, nowMs);
    assertNonNegativeInt(nowMs, "nowMs");
    return [...this.#ceilings.keys()]
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .flatMap((key) => this.getEffortCeiling(key, nowMs) ?? []);
  }

  recordEffortCeiling(entry: EffortCeiling): void {
    const store = this.#store();
    if (store !== undefined) {
      recordEffortCeiling(store, entry);
      return;
    }
    assertNonEmptyText(entry.scopeKey, "scopeKey");
    assertNonEmptyText(entry.maxEffort, "maxEffort");
    assertNonEmptyText(entry.reason, "reason");
    assertNonEmptyText(entry.source, "source");
    assertNonNegativeInt(entry.recordedAtMs, "recordedAtMs");
    assertNonNegativeInt(entry.expiresAtMs, "expiresAtMs");
    if (entry.expiresAtMs <= entry.recordedAtMs)
      throw new RangeError("expiresAtMs must be after recordedAtMs");
    this.#ceilings.set(entry.scopeKey, { ...entry });
  }

  clearEffortCeiling(scopeKey: string): boolean {
    const store = this.#store();
    if (store !== undefined) return clearEffortCeiling(store, scopeKey);
    assertNonEmptyText(scopeKey, "scopeKey");
    return this.#ceilings.delete(scopeKey);
  }

  getObserverCursor(key?: string): { cursor: number; entry: ObserverEnvelope | null } {
    return this.observer.getCursor(key);
  }

  advanceObserverCursor(input: CursorAdvanceInput): ObserverCursorResult {
    // Kill switch AO_FLEET_OBSERVER=off: no transition is recorded or emitted.
    if (!this.fleet.config.observer.enabled)
      return { changed: false, cursor: this.observer.getCursor().cursor, envelope: null };
    return this.observer.advanceCursor(input);
  }

  seedObserverPrs(entries: readonly CachedPrEntry[], fetchedAtMs = Date.now()): number {
    this.observer.seedCache(
      entries.map((entry) => ({
        repo: entry.repo,
        number: entry.number,
        kind: "pull_request" as const,
        state: entry.state,
        ...(entry.headRefOid === undefined ? {} : { headRefOid: entry.headRefOid }),
        ...(entry.baseRefName === undefined ? {} : { baseRefName: entry.baseRefName }),
        files: entry.files,
        ...(entry.filesTruncated === true ? { filesTruncated: true } : {}),
        ...(entry.renamesKnown === undefined ? {} : { renamesKnown: entry.renamesKnown }),
        stale: false,
        fetchedAtMs,
      })),
    );
    return entries.length;
  }

  detectPrOverlaps(repo?: string, entries?: readonly CachedPrEntry[]): PrOverlapReport {
    if (entries !== undefined) {
      const filtered =
        repo === undefined ? entries : entries.filter((entry) => entry.repo === repo);
      return detectPrOverlaps(filtered);
    }
    return this.observer.detectOverlaps(repo);
  }

  status(nowMs = Date.now()): {
    singleflight: { requests: number; loads: number; inFlight: number };
    burstShaper: { pending: number };
    wakeup: { pending: number; groups: number };
    ambientProbe: { fresh: number; stale: number };
    effortCeilings: number | undefined;
    observer: {
      requests: number;
      cacheHits: number;
      staleServed: number;
      revalidated304: number;
      rateLimitWaitMs: number;
      cursor: number;
    };
  } {
    const ambientProbe = { fresh: 0, stale: 0 };
    for (const key of this.#probeKeys.keys()) {
      const { status } = this.#probe.getState(key, nowMs);
      if (status !== "missing") ambientProbe[status]++;
    }
    const telemetry = this.observer.telemetry();
    return {
      singleflight: { requests: this.#requests, loads: this.#loads, inFlight: this.#inFlight },
      burstShaper: { pending: this.burstShaper.stats().pending },
      wakeup: this.#wakeupCounts(),
      ambientProbe,
      effortCeilings: this.#activeCeilingCount(nowMs),
      observer: {
        requests: telemetry.requests,
        cacheHits: telemetry.cacheHits,
        staleServed: telemetry.staleServed,
        revalidated304: telemetry.revalidated304,
        rateLimitWaitMs: telemetry.rateLimitWaitMs,
        cursor: telemetry.cursor,
      },
    };
  }
  #wakeupCounts(): { pending: number; groups: number } {
    const counts = { pending: 0, groups: 0 };
    for (const { pending, groups } of this.#wakeups.values()) {
      counts.pending += pending.size;
      counts.groups += groups.size;
    }
    return counts;
  }
  #activeCeilingCount(nowMs: number): number | undefined {
    try {
      return this.#store()?.read((db) =>
        readCount(
          db
            .prepare("SELECT count(*) AS active FROM effort_ceilings WHERE expires_at_ms > ?")
            .get(nowMs)?.active,
          "active",
        ),
      );
    } catch {
      // Health remains available when the optional database cannot be read.
      return undefined;
    }
  }
}
