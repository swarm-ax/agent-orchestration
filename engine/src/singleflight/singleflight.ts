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

export class Singleflight<T> {
  readonly #inflight = new Map<string, Promise<T>>();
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

  run(key: string, load: () => T | PromiseLike<T>, options?: { bypassTtl?: boolean }): Promise<T> {
    if (options?.bypassTtl !== true) {
      const cached = this.#cache.get(key);
      if (cached !== undefined) {
        const age = Math.max(0, this.#nowMs() - cached.storedAt);
        if (age < this.#freshTtlMs) return Promise.resolve(cached.value);
        if (age - this.#freshTtlMs < this.#staleTtlMs) {
          if (!this.#inflight.has(key)) void this.#load(key, load).catch(() => undefined);
          return Promise.resolve(cached.value);
        }
        this.#cache.delete(key);
      }
    }
    return this.#load(key, load);
  }

  inflight(key: string): Promise<T> | undefined {
    return this.#inflight.get(key);
  }

  /** Drops `key`'s in-flight entry if it is still `pending`: the next run starts fresh work. */
  forget(key: string, pending: Promise<T>): void {
    if (this.#inflight.get(key) === pending) this.#inflight.delete(key);
  }

  /** Delete `key` from the TTL cache only if its stored value is strictly `value`. */
  evictValue(key: string, value: T): void {
    if (this.#cache.get(key)?.value === value) this.#cache.delete(key);
  }

  #load(key: string, load: () => T | PromiseLike<T>): Promise<T> {
    const existing = this.#inflight.get(key);
    if (existing !== undefined) return existing;
    const pending = Promise.resolve()
      .then(load)
      .then((value) => {
        if (this.#inflight.get(key) !== pending) return value; // forgotten: never cache it (R5-1)
        if (this.#maxEntries > 0 && (this.#freshTtlMs > 0 || this.#staleTtlMs > 0)) {
          this.#cache.delete(key);
          this.#cache.set(key, { value, storedAt: this.#nowMs() });
          if (this.#cache.size > this.#maxEntries) {
            const oldest = this.#cache.keys().next();
            if (oldest.done !== true) this.#cache.delete(oldest.value);
          }
        }
        return value;
      })
      .finally(() => this.forget(key, pending));
    this.#inflight.set(key, pending);
    return pending;
  }
}

export const abortReason = (signal?: AbortSignal): Error =>
  signal?.reason instanceof Error ? signal.reason : new Error("Operation aborted");

/** Like `promise`, but a signal abort first rejects at once and runs `onLeave`; no listener stays. */
export function abortable<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onLeave?: () => void,
): Promise<T> {
  if (signal === undefined) return promise;
  return new Promise<T>((settle, reject) => {
    const leave = () => {
      reject(abortReason(signal));
      onLeave?.();
    };
    void promise.finally(() => signal.removeEventListener("abort", leave)).then(settle, reject);
    if (signal.aborted) leave();
    else signal.addEventListener("abort", leave, { once: true });
  });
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
