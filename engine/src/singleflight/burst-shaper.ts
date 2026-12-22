const priorities = ["P0", "P1", "P2", "P3"] as const;

export type ShaperTask = () => void;

export type Priority = (typeof priorities)[number];

export type BurstShaperOptions = {
  capacity: number;
  /** Refill rates and additive increase are measured in tokens per second. */
  maxRate: number;
  minRate?: number;
  additiveIncrease?: number;
  p0ReserveFraction?: number;
  quantum?: number;
  maxEntries?: number;
  nowMs?: () => number;
};

export type BurstRequest<T> = {
  readonly repo: string;
  readonly priority: Priority;
  readonly cost: number;
  readonly value: T;
};

type RepoQueue<T> = { requests: BurstRequest<T>[]; deficit: number; visiting: boolean };

function positive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export class BurstShaper<T = unknown> {
  readonly #queues = new Map<Priority, Map<string, RepoQueue<T>>>();
  readonly #capacity: number;
  readonly #reserve: number;
  readonly #quantum: number;
  readonly #maxRate: number;
  readonly #minRate: number;
  readonly #additiveIncrease: number;
  readonly #maxEntries: number;
  readonly #nowMs: () => number;
  #tokens: number;
  #rate: number;
  #updatedAt: number;
  #retryAt = -Infinity;
  #pending = 0;

  constructor(options: BurstShaperOptions) {
    const fraction = options.p0ReserveFraction ?? 0.25;
    this.#capacity = options.capacity;
    this.#reserve = this.#capacity * fraction;
    this.#quantum = options.quantum ?? Math.min(this.#capacity, Math.max(1, this.#capacity / 64));
    this.#maxRate = options.maxRate;
    this.#minRate = options.minRate ?? this.#maxRate / 16;
    this.#additiveIncrease = options.additiveIncrease ?? this.#maxRate / 16;
    this.#maxEntries = options.maxEntries ?? 256;
    this.#nowMs = options.nowMs ?? Date.now;
    this.#tokens = this.#capacity;
    this.#rate = this.#maxRate;
    this.#updatedAt = this.#nowMs();
    if (!positive(this.#capacity) || !(fraction >= 0 && fraction <= 0.9)) {
      throw new RangeError("Capacity must be positive and p0ReserveFraction must be in [0, 0.9]");
    }
    if (
      !positive(this.#quantum) ||
      this.#quantum < this.#capacity / 1024 ||
      this.#quantum > this.#capacity
    ) {
      throw new RangeError("quantum must be between capacity / 1024 and capacity");
    }
    if (!positive(this.#minRate) || !positive(this.#maxRate) || this.#minRate > this.#maxRate) {
      throw new RangeError("Rates must be positive and minRate must not exceed maxRate");
    }
    if (
      !positive(this.#additiveIncrease) ||
      !Number.isSafeInteger(this.#maxEntries) ||
      this.#maxEntries < 1
    ) {
      throw new RangeError(
        "additiveIncrease must be positive and maxEntries must be a positive safe integer",
      );
    }
    for (const priority of priorities) this.#queues.set(priority, new Map());
  }

  /** Whether a request of this priority and cost can ever fit the bucket (the P0 reserve aside). */
  admits(priority: BurstRequest<T>["priority"], cost = 1): boolean {
    return positive(cost) && cost <= this.#capacity - (priority === "P0" ? 0 : this.#reserve);
  }

  /** Returns false when the pending queue is full. Dispatch admitted work with drain(). */
  enqueue(request: BurstRequest<T>): boolean {
    const queues = this.#queues.get(request.priority);
    if (queues === undefined || !this.admits(request.priority, request.cost)) {
      throw new RangeError("Invalid priority or cost exceeds the usable bucket capacity");
    }
    if (this.#pending === this.#maxEntries) return false;
    let repo = queues.get(request.repo);
    if (repo === undefined) {
      repo = { requests: [], deficit: 0, visiting: false };
      queues.set(request.repo, repo);
    }
    repo.requests.push({ ...request });
    this.#pending++;
    return true;
  }

  /** Drops a still-queued request by its value; false when it already left the queue. */
  cancel(request: Omit<BurstRequest<T>, "cost">): boolean {
    const queues = this.#queues.get(request.priority);
    const queued = queues?.get(request.repo)?.requests ?? [];
    const at = queued.findIndex((entry) => entry.value === request.value);
    if (at < 0) return false;
    this.#pending -= queued.splice(at, 1).length;
    if (queued.length === 0) queues?.delete(request.repo); // the repo goes with its last request
    return true;
  }

  /** Returns dispatchable requests in priority and DRR order. The caller controls wakeups. */
  drain(): BurstRequest<T>[] {
    this.#refill();
    const ready: BurstRequest<T>[] = [];
    if (this.#updatedAt < this.#retryAt) return ready;
    for (const [priority, queues] of this.#queues) {
      const reserve = priority === "P0" ? 0 : this.#reserve;
      if (!this.#drainPriority(queues, reserve, ready)) break;
    }
    return ready;
  }

  recordRateLimit(retryAfterMs = 0): void {
    if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
      throw new RangeError("retryAfterMs must be finite and nonnegative");
    }
    this.#refill();
    this.#rate = Math.max(this.#minRate, this.#rate * 0.5);
    this.#retryAt = Math.max(this.#retryAt, this.#updatedAt + retryAfterMs);
  }

  recordSuccess(): void {
    this.#refill();
    this.#rate = Math.min(this.#maxRate, this.#rate + this.#additiveIncrease);
  }

  /** `repos` counts the repo queues kept, one per repo with a request still queued (R2-4). */
  stats(): { tokens: number; rate: number; pending: number; retryAtMs: number; repos: number } {
    this.#refill();
    let repos = 0;
    for (const queues of this.#queues.values()) repos += queues.size;
    return {
      tokens: this.#tokens,
      rate: this.#rate,
      pending: this.#pending,
      retryAtMs: this.#retryAt,
      repos,
    };
  }

  #refill(): void {
    const now = this.#nowMs();
    if (now <= this.#updatedAt) return;
    const elapsed = (now - this.#updatedAt) / 1000;
    this.#tokens = Math.min(this.#capacity, this.#tokens + elapsed * this.#rate);
    this.#updatedAt = now;
  }

  #drainPriority(
    queues: Map<string, RepoQueue<T>>,
    reserve: number,
    ready: BurstRequest<T>[],
  ): boolean {
    for (const [key, repo] of queues) {
      if (!repo.visiting) {
        repo.deficit += this.#quantum;
        repo.visiting = true;
      }
      while (repo.requests.length > 0) {
        const next = repo.requests[0];
        if (next === undefined || next.cost > repo.deficit) break;
        // Resume this visit after refill so cheaper requests cannot starve this one.
        if (next.cost > this.#tokens - reserve) return false;
        this.#tokens = Math.max(reserve, this.#tokens - next.cost);
        repo.deficit -= next.cost;
        repo.requests.shift();
        this.#pending--;
        ready.push(next);
      }
      queues.delete(key);
      if (repo.requests.length > 0) {
        repo.visiting = false;
        queues.set(key, repo);
      }
    }
    return true;
  }
}
