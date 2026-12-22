import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

export type SingleflightOptions = {
  freshTtlMs?: number;
  /** Additional time after freshness expires during which a cached value can be served. */
  staleTtlMs?: number;
  maxEntries?: number;
  nowMs?: () => number;
};

type Cached<T> = { value: T; storedAt: number };

/** What a load sees of its read: aborted once every reader left; `fail` runs readers' `onFail` now. */
export type Flight = { readonly signal: AbortSignal; fail(error: unknown): void };
export type RunOptions = {
  bypassTtl?: boolean;
  /** Leaves the read early: rejects with the signal's reason; the last reader to leave ends it. */
  signal?: AbortSignal;
  /** Runs synchronously when the load calls `flight.fail`, before the read settles. */
  onFail?: (error: unknown) => void;
};
type Reader<T> = {
  settle(value: T): void;
  reject(error: unknown): void;
  onFail: ((error: unknown) => void) | undefined;
  detach(): void;
};
/** The readers of one in-flight read, shared by every consumer of its key (review R1-R3). */
type Entry<T> = {
  readonly promise: Promise<T>;
  readonly readers: Set<Reader<T>>;
  readonly controller: AbortController;
  /** Readers with no signal: they never leave. */
  anchored: number;
};

export class Singleflight<T> {
  readonly #inflight = new Map<string, Entry<T>>();
  readonly #cache = new Map<string, Cached<T>>();
  readonly #freshTtlMs: number;
  readonly #staleTtlMs: number;
  readonly #maxEntries: number;
  readonly #nowMs: () => number;

  constructor(options: SingleflightOptions = {}) {
    this.#freshTtlMs = options.freshTtlMs ?? 0;
    this.#staleTtlMs = options.staleTtlMs ?? 0;
    this.#maxEntries = options.maxEntries ?? 256;
    this.#nowMs = options.nowMs ?? Date.now;
    if (![this.#freshTtlMs, this.#staleTtlMs].every((ttl) => Number.isFinite(ttl) && ttl >= 0)) {
      throw new RangeError("Cache TTLs must be finite and nonnegative");
    }
    if (!Number.isSafeInteger(this.#maxEntries) || this.#maxEntries < 0) {
      throw new RangeError("maxEntries must be a nonnegative safe integer");
    }
  }

  /** A cached answer is never a reader: it does not join, hold or end the read in flight. */
  run(
    key: string,
    load: (flight: Flight) => T | PromiseLike<T>,
    options: RunOptions = {},
  ): Promise<T> {
    const { signal } = options;
    if (signal?.aborted === true) return rejectWith<T>(signal);
    if (options.bypassTtl !== true) {
      const cached = this.#cache.get(key);
      if (cached !== undefined) {
        const age = Math.max(0, this.#nowMs() - cached.storedAt);
        if (age < this.#freshTtlMs) return Promise.resolve(cached.value);
        if (age - this.#freshTtlMs < this.#staleTtlMs) {
          // The refresh starts with no reader; only readers that join it can end it (C14, C15).
          if (!this.#inflight.has(key)) this.#start(key, load);
          return Promise.resolve(cached.value);
        }
        this.#cache.delete(key);
      }
    }
    const entry = this.#inflight.get(key) ?? this.#start(key, load);
    if (signal === undefined && options.onFail === undefined) {
      entry.anchored++;
      return entry.promise;
    }
    const { promise, resolve: settle, reject } = Promise.withResolvers<T>();
    const leave = () => {
      if (!entry.readers.delete(reader)) return;
      // The last reader abandons the read: state first, so a retry from any listener starts a new
      // read, then the side effects (R2-1).
      const last = entry.readers.size === 0 && entry.anchored === 0;
      if (last) this.#forget(key, entry);
      reject(abortReason(signal));
      if (last) entry.controller.abort(abortReason(signal));
    };
    const detach = () => signal?.removeEventListener("abort", leave);
    const reader: Reader<T> = { settle, reject, onFail: options.onFail, detach };
    entry.readers.add(reader);
    signal?.addEventListener("abort", leave, { once: true });
    return promise;
  }

  readonly inflight = (key: string): Promise<T> | undefined => this.#inflight.get(key)?.promise;

  /** Readers with a signal still in `key`'s read; a reader that left is not counted or kept. */
  readonly readers = (key: string): number => this.#inflight.get(key)?.readers.size ?? 0;

  /** Delete `key` from the TTL cache only if its stored value is strictly `value`. */
  evictValue(key: string, value: T): void {
    if (this.#cache.get(key)?.value === value) this.#cache.delete(key);
  }

  #forget(key: string, entry: Entry<T>): void {
    if (this.#inflight.get(key) === entry) this.#inflight.delete(key);
  }

  #publish(key: string, value: T): void {
    if (this.#maxEntries === 0 || (this.#freshTtlMs === 0 && this.#staleTtlMs === 0)) return;
    this.#cache.delete(key);
    this.#cache.set(key, { value, storedAt: this.#nowMs() });
    if (this.#cache.size <= this.#maxEntries) return;
    const oldest = this.#cache.keys().next();
    if (oldest.done !== true) this.#cache.delete(oldest.value);
  }

  #start(key: string, load: (flight: Flight) => T | PromiseLike<T>): Entry<T> {
    const controller = new AbortController();
    const readers = new Set<Reader<T>>();
    const flight: Flight = {
      signal: controller.signal,
      fail: (error) => {
        for (const reader of readers) reader.onFail?.(error);
      },
    };
    // The answer is one transition: forget the key, publish the value, settle the readers still
    // in the read, all in the reaction that sees the outcome (R2-2). An abandoned read changes
    // nothing.
    const answer = (deliver: (reader: Reader<T>) => void, value?: { value: T }): void => {
      if (this.#inflight.get(key) !== entry) return;
      this.#inflight.delete(key);
      if (value !== undefined) this.#publish(key, value.value);
      for (const reader of readers) {
        reader.detach();
        deliver(reader);
      }
      readers.clear();
    };
    const promise = Promise.resolve()
      .then(() => load(flight))
      .then(
        (value) => {
          answer((reader) => reader.settle(value), { value });
          return value;
        },
        (error: unknown) => {
          answer((reader) => reader.reject(error));
          throw error;
        },
      );
    promise.catch(() => undefined); // its readers and `inflight()` callers observe the rejection
    const entry: Entry<T> = { promise, readers, controller, anchored: 0 };
    this.#inflight.set(key, entry);
    return entry;
  }
}

/** A caller's own abort rejects with its signal's reason, verbatim, whatever its type (R1-4). */
export const abortReason = (signal?: AbortSignal): unknown =>
  signal === undefined ? new Error("Operation aborted") : signal.reason;

function rejectWith<T>(signal: AbortSignal): Promise<T> {
  const { promise, reject } = Promise.withResolvers<T>();
  reject(signal.reason);
  return promise;
}

export function inflightLockPath(dir: string, key: string): string {
  const digest = createHash("sha256").update(key, "utf8").digest("hex");
  return join(dir, `${digest}.lock`);
}

function releaseLock(path: string, identity: { dev: bigint; ino: bigint }): void {
  try {
    const current = lstatSync(path, { bigint: true });
    if (current.isFile() && current.dev === identity.dev && current.ino === identity.ino) {
      unlinkSync(path);
    }
  } catch (error) {
    if (
      typeof error !== "object" ||
      error === null ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }
}

/** Use a private directory under trusted parents. An existing lock causes EEXIST. */
export async function withInflightFileLock<T>(
  dir: string,
  key: string,
  action: () => T | PromiseLike<T>,
): Promise<T> {
  const directory = resolve(dir);
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) {
    throw new Error("Inflight lock directory must be a private directory");
  }
  const path = inflightLockPath(directory, key);
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const identity = fstatSync(fd, { bigint: true });
    try {
      return await action();
    } finally {
      releaseLock(path, identity);
    }
  } finally {
    closeSync(fd);
  }
}
