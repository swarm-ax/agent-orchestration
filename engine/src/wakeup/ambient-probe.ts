export interface AmbientProbeOptions {
  readonly ttlMs?: number;
  readonly minBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxEntries?: number;
}

type RefreshReason = "exhaust" | "missing" | "stale";

export interface AmbientProbeState<T> {
  readonly status: "fresh" | "stale" | "missing";
  readonly value?: T;
  readonly ageMs?: number;
  readonly shouldRefresh: boolean;
  readonly reason?: RefreshReason;
}

interface ProbeEntry<T> {
  readonly success?: { value: T; atMs: number };
  readonly failure?: { atMs: number; delayMs: number };
  readonly exhausted?: boolean;
  readonly updatedAtMs: number;
}

const priority = { exhaust: 0, missing: 1, stale: 2 } satisfies Record<RefreshReason, number>;

function validateInput(key: string, nowMs: number): void {
  if (typeof key !== "string" || key.trim().length === 0)
    throw new TypeError("key must be non-empty");
  if (!Number.isFinite(nowMs)) throw new RangeError("timestamp must be finite");
}

export class AmbientProbeScheduler<T> {
  readonly #ttlMs: number;
  readonly #minBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #maxEntries: number;
  readonly #entries = new Map<string, ProbeEntry<T>>();

  constructor({
    ttlMs = 120_000,
    minBackoffMs = 1_000,
    maxBackoffMs = 60_000,
    maxEntries = 256,
  }: AmbientProbeOptions = {}) {
    for (const [name, value] of Object.entries({ ttlMs, minBackoffMs, maxBackoffMs, maxEntries })) {
      if (!Number.isInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive integer`);
      }
    }
    if (minBackoffMs > maxBackoffMs)
      throw new RangeError("minBackoffMs must not exceed maxBackoffMs");
    this.#ttlMs = ttlMs;
    this.#minBackoffMs = minBackoffMs;
    this.#maxBackoffMs = maxBackoffMs;
    this.#maxEntries = maxEntries;
  }

  getState(key: string, nowMs: number): AmbientProbeState<T> {
    validateInput(key, nowMs);
    const entry = this.#entries.get(key);
    const success = entry?.success;
    const ageMs = success === undefined ? 0 : Math.max(0, nowMs - success.atMs);
    if (success !== undefined && entry?.exhausted !== true && ageMs < this.#ttlMs) {
      return { status: "fresh", value: success.value, ageMs, shouldRefresh: false };
    }

    const failure = entry?.failure;
    const shouldRefresh = failure === undefined || nowMs - failure.atMs >= failure.delayMs;
    const status = success === undefined ? "missing" : "stale";
    const reason = entry?.exhausted === true ? "exhaust" : status;
    return success === undefined
      ? { status, shouldRefresh, reason }
      : { status, value: success.value, ageMs, shouldRefresh, reason };
  }

  markExhausted(key: string, nowMs: number): void {
    validateInput(key, nowMs);
    const success = this.#entries.get(key)?.success;
    this.#set(key, {
      exhausted: true,
      ...(success === undefined ? {} : { success }),
      updatedAtMs: nowMs,
    });
  }

  recordSuccess(key: string, value: T, nowMs: number): void {
    validateInput(key, nowMs);
    this.#set(key, { success: { value, atMs: nowMs }, updatedAtMs: nowMs });
  }

  recordFailure(key: string, _error: unknown, nowMs: number): void {
    validateInput(key, nowMs);
    const entry = this.#entries.get(key);
    const previous = entry?.failure;
    const delayMs =
      previous === undefined
        ? this.#minBackoffMs
        : Math.min(previous.delayMs * 2, this.#maxBackoffMs);
    this.#set(key, { ...entry, failure: { atMs: nowMs, delayMs }, updatedAtMs: nowMs });
  }

  keysNeedingRefresh(nowMs: number, keys: Iterable<string>): string[] {
    if (!Number.isFinite(nowMs)) throw new RangeError("timestamp must be finite");
    const candidates = [];
    for (const key of new Set(keys)) {
      const { shouldRefresh, reason } = this.getState(key, nowMs);
      if (shouldRefresh && reason !== undefined) {
        const entry = this.#entries.get(key);
        const atMs = entry?.success?.atMs ?? entry?.updatedAtMs ?? Number.NEGATIVE_INFINITY;
        candidates.push({ key, priority: priority[reason], atMs });
      }
    }
    candidates.sort((left, right) => left.priority - right.priority || left.atMs - right.atMs);
    return candidates.map(({ key }) => key);
  }

  #set(key: string, entry: ProbeEntry<T>): void {
    this.#entries.set(key, entry);
    if (this.#entries.size <= this.#maxEntries) return;

    let oldest: { key: string; atMs: number } | undefined;
    for (const [candidate, item] of this.#entries) {
      if (oldest === undefined || item.updatedAtMs < oldest.atMs) {
        oldest = { key: candidate, atMs: item.updatedAtMs };
      }
    }
    if (oldest !== undefined) this.#entries.delete(oldest.key);
  }
}
