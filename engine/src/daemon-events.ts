import { randomUUID } from "node:crypto";

import { isRpcResponse, record } from "./contracts.ts";
import { pythonRegex } from "./parity/regex.ts";

type Invalidation = { repo: string | null; kind: string; ref?: string };
type Event = Invalidation & { seq: number; at: string };
type Cursor = {
  since_seq: number;
  epoch?: string;
  repo?: string | null;
  kinds?: string[];
  wait_ms?: number;
};

function valid(value: unknown): value is Cursor {
  if (!record(value)) return false;
  const { since_seq, epoch, repo, kinds, wait_ms } = value;
  return (
    typeof since_seq === "number" &&
    Number.isSafeInteger(since_seq) &&
    since_seq >= 0 &&
    (epoch === undefined || typeof epoch === "string") &&
    (repo === undefined || repo === null || typeof repo === "string") &&
    (kinds === undefined ||
      (Array.isArray(kinds) && kinds.every((item: unknown) => typeof item === "string"))) &&
    (wait_ms === undefined ||
      (typeof wait_ms === "number" && Number.isSafeInteger(wait_ms) && wait_ms >= 0))
  );
}

// As strip_ref_list_credentials does, clean every URL in a ref list. Split each userinfo at
// the last @ in its authority. Event routing never needs a query or fragment, even outside
// forge routes: drop each one up to the whitespace, or the `,` `;` `)` before it, that ends it.
// Splitting on a pattern and joining replaces every match.
const queryOrFragment = pythonRegex(String.raw`[?#]\S*?(?=[),;]*(?:\s|$))`);
const userinfo = pythonRegex(String.raw`//[^/?#\s]*@`);
function publicLabel(value: string) {
  const url = value.trim();
  if (!url.includes("://") && !url.startsWith("//")) return value;
  return url.split(queryOrFragment).join("").split(userinfo).join("//");
}

// Keep only the command and bounded routing labels. Never retain the request or result.
function routing(params: unknown): Invalidation {
  if (!record(params) || typeof params.command !== "string") return { kind: "mutate", repo: null };
  const argv: unknown[] = Array.isArray(params.argv) ? params.argv : [];
  function label(...flags: string[]) {
    let result: string | undefined;
    for (const [i, arg] of argv.entries()) {
      if (arg === "--") break;
      if (typeof arg !== "string") continue;
      const flag = flags.find((name) => arg === name || arg.startsWith(name + "="));
      if (flag === undefined) continue;
      const value =
        arg === flag
          ? argv[i + 1]
          : arg.startsWith(flag + "=")
            ? arg.slice(flag.length + 1)
            : undefined;
      if (
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= 256 &&
        !value.startsWith("-")
      )
        result = publicLabel(value);
    }
    return result;
  }
  const ref = label("--ref");
  return {
    kind: params.command,
    // Advisory label: clients requiring all invalidations should omit the repo filter.
    repo: label("--repo", "--repo-name") ?? null,
    ...(ref === undefined ? {} : { ref }),
  };
}

function expectsReply(item: unknown) {
  return !record(item) || "id" in item || item.jsonrpc !== "2.0" || typeof item.method !== "string";
}

const defaultMaxWaiters = 1024;
const maxWaitersLimit = 65536;

export function parseMaxWaiters(raw: string | undefined): number {
  if (raw === undefined) return defaultMaxWaiters;
  if (raw === "") return Number.NaN;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 48 || code > 57) return Number.NaN;
  }
  return Number(raw);
}

type BucketRef = {
  set: Set<Waiter>;
  kind: string | undefined;
};

type Waiter = {
  wake: (event?: Event) => void;
  buckets: BucketRef[];
};

type KindBuckets = {
  any: Set<Waiter>;
  byKind: Map<string, Set<Waiter>>;
};

function emptyKindBuckets(): KindBuckets {
  return { any: new Set(), byKind: new Map() };
}

function addToBucket(repoBuckets: KindBuckets, kind: string | undefined, waiter: Waiter): void {
  let bucket: Set<Waiter>;
  if (kind === undefined) bucket = repoBuckets.any;
  else {
    const existing = repoBuckets.byKind.get(kind);
    if (existing) bucket = existing;
    else {
      bucket = new Set();
      repoBuckets.byKind.set(kind, bucket);
    }
  }
  bucket.add(waiter);
  waiter.buckets.push({ set: bucket, kind });
}

export class EventBus {
  readonly epoch = randomUUID();
  readonly capacity: number;
  readonly maxWaiters: number;
  private readonly ring: Event[] = [];
  private seq = 0;
  private readonly waiters = new Set<Waiter>();
  private readonly anyRepo = emptyKindBuckets();
  private readonly nullRepo = emptyKindBuckets();
  private readonly byRepo = new Map<string, KindBuckets>();
  private readonly listeners = new Set<(event?: Event) => void>();
  constructor(capacity: number, maxWaiters = defaultMaxWaiters) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 65536)
      throw new Error(
        "Invalid event capacity; action: set preferences.daemon.event_capacity to an integer from 1 to 65536",
      );
    if (!Number.isInteger(maxWaiters) || maxWaiters < 1 || maxWaiters > maxWaitersLimit)
      throw new Error(
        `Invalid event waiter cap; action: set AO_EVENT_MAX_WAITERS to an integer from 1 to ${maxWaitersLimit}`,
      );
    this.capacity = capacity;
    this.maxWaiters = maxWaiters;
  }

  get waiterCount(): number {
    return this.waiters.size;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  // Push hook for long-lived streams: called on every publish, and once with no event on close.
  // Listeners take no waiter slot, so AO_EVENT_MAX_WAITERS keeps bounding long polls alone.
  subscribe(listener: (event?: Event) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // Exposed for unit tests inspecting bucket hygiene after wake/cancel.
  get repoBucketCount(): number {
    return this.byRepo.size;
  }

  private repoBuckets(repo: string | null | undefined, create: boolean): KindBuckets | undefined {
    if (repo === undefined) return this.anyRepo;
    if (repo === null) return this.nullRepo;
    const existing = this.byRepo.get(repo);
    if (existing || !create) return existing;
    const created = emptyKindBuckets();
    this.byRepo.set(repo, created);
    return created;
  }

  private addWaiter(cursor: Cursor, kinds: Set<string> | undefined, waiter: Waiter): void {
    this.waiters.add(waiter);
    const bucket = this.repoBuckets(cursor.repo, true);
    if (!bucket) return;
    if (kinds === undefined) addToBucket(bucket, undefined, waiter);
    else for (const kind of kinds) addToBucket(bucket, kind, waiter);
  }

  private removeWaiter(repo: string | null | undefined, waiter: Waiter): void {
    this.waiters.delete(waiter);
    const repoBuckets = this.repoBuckets(repo, false);
    for (const ref of waiter.buckets) {
      ref.set.delete(waiter);
      if (ref.kind !== undefined && ref.set.size === 0 && repoBuckets)
        repoBuckets.byKind.delete(ref.kind);
    }
    waiter.buckets.length = 0;
    if (
      typeof repo === "string" &&
      repoBuckets &&
      repoBuckets.any.size === 0 &&
      repoBuckets.byKind.size === 0
    )
      this.byRepo.delete(repo);
  }

  private notifyBuckets(buckets: KindBuckets | undefined, event: Event): void {
    if (!buckets) return;
    for (const waiter of buckets.any) waiter.wake(event);
    const kindSet = buckets.byKind.get(event.kind);
    if (kindSet) for (const waiter of kindSet) waiter.wake(event);
  }

  // The worker replies in input order, omitting notifications. IDs can repeat.
  committed(request: unknown, raw: string): void {
    if (raw === "" || (record(request) && request.method === "query")) return;
    const reply: unknown = JSON.parse(raw);
    const items: unknown[] = Array.isArray(request) ? request.filter(expectsReply) : [request];
    const replies: unknown[] = Array.isArray(reply) ? reply : [reply];
    if (items.length !== replies.length) return;
    for (const [i, item] of items.entries()) {
      const result = replies[i];
      if (
        !record(item) ||
        item.method !== "mutate" ||
        !isRpcResponse(result) ||
        result.id !== item.id ||
        !("result" in result) ||
        (record(result.result) && "writes" in result.result && result.result.writes === false)
      )
        continue;
      this.publish(routing(item.params));
    }
  }

  publish(labels: Invalidation): void {
    const event = { ...labels, seq: ++this.seq, at: new Date().toISOString() };
    this.ring[(event.seq - 1) % this.capacity] = event;
    this.notifyBuckets(this.anyRepo, event);
    this.notifyBuckets(event.repo === null ? this.nullRepo : this.byRepo.get(event.repo), event);
    for (const listener of this.listeners) listener(event);
  }

  close(): void {
    for (const waiter of this.waiters) waiter.wake();
    for (const listener of this.listeners) listener();
  }

  async read(
    cursor: Cursor,
    signal?: AbortSignal,
  ): Promise<
    | { epoch: string; events: Event[]; next_seq: number; oldest_seq: number; truncated: boolean }
    | undefined
  > {
    const kinds = cursor.kinds && new Set(cursor.kinds);
    const matches = (event: Event) =>
      (cursor.repo === undefined || cursor.repo === event.repo) &&
      (kinds === undefined || kinds.has(event.kind));
    const snapshot = () => {
      const oldest = Math.max(1, this.seq - this.capacity + 1);
      const reset = cursor.epoch !== undefined && cursor.epoch !== this.epoch;
      const truncated = reset || cursor.since_seq < oldest - 1 || cursor.since_seq > this.seq;
      const events: Event[] = [];
      for (let n = truncated ? oldest : cursor.since_seq + 1; n <= this.seq; n++) {
        const event = this.ring[(n - 1) % this.capacity];
        if (event && matches(event)) events.push(event);
      }
      return { epoch: this.epoch, events, next_seq: this.seq, oldest_seq: oldest, truncated };
    };
    const initial = snapshot();
    const wait = Math.min(cursor.wait_ms ?? 0, 4000);
    if (signal?.aborted === true || !wait || initial.truncated || initial.events.length)
      return initial;
    if (this.waiters.size >= this.maxWaiters) return undefined;
    await new Promise<void>((resolve) => {
      const waiter: Waiter = {
        buckets: [],
        wake: (event?: Event) => {
          if (event && !matches(event)) return;
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          this.removeWaiter(cursor.repo, waiter);
          resolve();
        },
      };
      const cancel = () => waiter.wake();
      signal?.addEventListener("abort", cancel, { once: true });
      const timer = setTimeout(cancel, wait);
      this.addWaiter(cursor, kinds, waiter);
    });
    return snapshot();
  }

  async reply(params: unknown, budget = Infinity, signal?: AbortSignal): Promise<object> {
    if (!valid(params)) return { error: { code: -32602, message: "Invalid event cursor" } };
    const remaining = Math.max(0, budget - 100);
    const result = await this.read(
      {
        ...params,
        wait_ms: Math.min(params.wait_ms ?? 0, remaining),
      },
      signal,
    );
    return result ? { result } : { error: { code: -32002, message: "Too many event waiters" } };
  }
}
