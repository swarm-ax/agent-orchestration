import type { BurstShaper, Priority } from "./burst-shaper.ts";
import type { EtagCache } from "./etag-cache.ts";
import type { ForgeClient } from "./forge-client.ts";
import {
  buildBatchedRepoQuery,
  buildBatchGraphqlDocument,
  isRecord,
  splitRepo,
} from "./forge-graphql.ts";
export { buildBatchedRepoQuery, buildBatchGraphqlDocument, splitRepo };
import type { CachedPrEntry, PrFileEntry } from "./overlap.ts";
import type { Singleflight } from "./singleflight.ts";

export type ObserveMode = "board" | "land-check";
export type ObservedState = "open" | "closed" | "merged";

export type ObserveTarget = {
  readonly repo: string;
  readonly number: number;
  readonly runId?: string;
  readonly attempt?: number;
};

export type ObservedItem = {
  readonly repo: string;
  readonly number: number;
  readonly kind?: "issue" | "pull_request";
  readonly state: ObservedState;
  readonly headRefOid?: string;
  readonly baseRefName?: string;
  readonly runId?: string;
  readonly attempt?: number;
  readonly files?: readonly PrFileEntry[];
  readonly filesTruncated?: boolean;
  readonly renamesKnown?: boolean;
  readonly stale: boolean;
  readonly fetchedAtMs: number;
};

export type ObserverEnvelope = {
  readonly cursor: number;
  readonly key: string;
  readonly repo: string;
  readonly number: number;
  readonly state: ObservedState;
  readonly previousState: ObservedState | undefined;
  readonly headRefOid: string | undefined;
  readonly runId: string | undefined;
  readonly attempt: number | undefined;
  readonly atMs: number;
  readonly requiresResponse: false;
  readonly requestsWork: false;
};

export type CursorAdvanceInput = {
  readonly repo: string;
  readonly number: number;
  readonly state: ObservedState;
  readonly headRefOid?: string;
  readonly runId?: string;
  readonly attempt?: number;
  readonly atMs?: number;
};

export type ObserverCursorResult = {
  readonly changed: boolean;
  readonly cursor: number;
  readonly envelope: ObserverEnvelope | null;
};

export type ObserverTelemetry = {
  readonly requests: number;
  readonly cacheHits: number;
  readonly staleServed: number;
  readonly revalidated304: number;
  readonly rateLimitWaitMs: number;
  readonly emittedEnvelopes: number;
  readonly dedupedPolls: number;
  readonly cursor: number;
};

export type ObserveOptions = {
  readonly mode?: ObserveMode;
  readonly priority?: Priority;
  readonly busy?: boolean;
  /** One per call: it rejects at once with the signal's reason; reads no other call awaits end. */
  readonly signal?: AbortSignal;
  /** Called once per forge answer or rate limit behind this call, as soon as it arrives. */
  readonly onForge?: (answer: ForgeSignal) => void;
};

/** A forge answer or rate limit; calls coalesced onto one flight share `source`: count it once. */
type ForgeSignal = { readonly rateLimited: boolean; readonly source: object };

export type ObserveResult = {
  readonly items: readonly ObservedItem[];
  readonly envelopes: readonly ObserverEnvelope[];
  readonly cursor: number;
  readonly telemetry: ObserverTelemetry;
};

export type BatchObserverOptions = {
  readonly client: ForgeClient;
  readonly maxBatchSize?: number;
  readonly maxConcurrency?: number;
  readonly freshTtlMs?: number;
  readonly staleTtlMs?: number;
  readonly nowMs?: () => number;
  readonly singleflight?: Singleflight<unknown>;
  readonly etagCache?: EtagCache;
  readonly shaper?: BurstShaper<() => void>;
};

export function formatObserverCursorKey(parts: {
  readonly repo: string;
  readonly number?: number | undefined;
  readonly head?: string | undefined;
  readonly run?: string | undefined;
  readonly attempt?: number | undefined;
}): string {
  return JSON.stringify([
    parts.repo,
    parts.number ?? null,
    parts.head ?? null,
    parts.run ?? null,
    parts.attempt ?? null,
  ]);
}

function parseState(value: unknown): ObservedState | undefined {
  if (value === "OPEN" || value === "open") return "open";
  if (value === "CLOSED" || value === "closed") return "closed";
  if (value === "MERGED" || value === "merged") return "merged";
  return undefined;
}

function parseFiles(node: Record<string, unknown>): {
  files: string[] | undefined;
  filesTruncated: boolean;
} {
  const container = isRecord(node.files) ? node.files : undefined;
  const pageInfo = isRecord(container?.pageInfo) ? container.pageInfo : undefined;
  const filesTruncated = pageInfo?.hasNextPage === true;
  const nodes = container?.nodes;
  if (!Array.isArray(nodes)) return { files: undefined, filesTruncated };
  const out: string[] = [];
  for (const item of nodes) {
    if (isRecord(item) && typeof item.path === "string" && item.path.trim() !== "") {
      out.push(item.path);
    }
  }
  return { files: out, filesTruncated };
}

function parseBatchNode(
  repo: string,
  num: number,
  node: Record<string, unknown>,
  nowMs: number,
  target: ObserveTarget | undefined,
): ObservedItem {
  const isPr = node.pullState !== undefined;
  const state = parseState(isPr ? node.pullState : node.issueState);
  if (state === undefined) {
    throw new Error(`Invalid forge GraphQL batch response for ${repo}: invalid node r${num}`);
  }
  const parsedFiles = isPr ? parseFiles(node) : { files: undefined, filesTruncated: false };
  const headRefOid = typeof node.headRefOid === "string" ? node.headRefOid : undefined;
  const baseRefName = typeof node.baseRefName === "string" ? node.baseRefName : undefined;
  return {
    repo,
    number: num,
    kind: isPr ? "pull_request" : "issue",
    state,
    ...(headRefOid === undefined ? {} : { headRefOid }),
    ...(baseRefName === undefined ? {} : { baseRefName }),
    ...(target?.runId === undefined ? {} : { runId: target.runId }),
    ...(target?.attempt === undefined ? {} : { attempt: target.attempt }),
    ...(parsedFiles.files === undefined ? {} : { files: parsedFiles.files }),
    ...(parsedFiles.filesTruncated ? { filesTruncated: true } : {}),
    ...(isPr ? { renamesKnown: false } : {}),
    stale: false,
    fetchedAtMs: nowMs,
  };
}

export class BatchCancelledError extends Error {
  constructor() {
    super("Batch observation cancelled");
    this.name = "BatchCancelledError";
  }
}

export type BatchEntry = { readonly seq: number; readonly item: ObservedItem };
export type BatchResult = { readonly entries: readonly BatchEntry[]; readonly fromTtl: boolean };

export type ObservationContext = {
  readonly mode: ObserveMode;
  readonly abort: AbortController;
  readonly onForge: (answer: ForgeSignal) => void;
  readonly flights: Set<BatchFlight>;
  readonly canRecover: (repo: string, numbers: readonly number[]) => boolean;
};

export type BatchFlight = {
  readonly key: string;
  readonly waiters: Set<ObservationContext>;
  hadAbort: boolean;
  readonly abort: AbortController;
};

export function abortObservation(ctx: ObservationContext, reason?: unknown): void {
  if (ctx.abort.signal.aborted) return;
  for (const flight of ctx.flights) {
    flight.hadAbort = true;
    flight.waiters.delete(ctx);
    if (flight.waiters.size === 0) flight.abort.abort(new BatchCancelledError());
  }
  ctx.flights.clear();
  ctx.abort.abort(reason ?? new BatchCancelledError());
}

export class FlightTelemetryDedup {
  readonly #seqs = new Set<number>();
  readonly #errors = new WeakSet<object>();
  readonly #maxSeqs: number;
  constructor(maxSeqs = 512) {
    this.#maxSeqs = maxSeqs;
  }
  seenSeq(seq: number): boolean {
    if (this.#seqs.has(seq)) return false;
    this.#seqs.add(seq);
    if (this.#seqs.size > this.#maxSeqs) {
      const oldest = this.#seqs.values().next();
      if (oldest.done !== true) this.#seqs.delete(oldest.value);
    }
    return true;
  }
  seenError(error: unknown): boolean {
    if (typeof error !== "object" || error === null || this.#errors.has(error)) return false;
    this.#errors.add(error);
    return true;
  }
}

export function abortUnrecoverableWaiters(
  flight: BatchFlight,
  repo: string,
  numbers: readonly number[],
  error: unknown,
): void {
  for (const waiter of flight.waiters) {
    if (waiter.mode === "land-check" || !waiter.canRecover(repo, numbers)) {
      abortObservation(waiter, error);
    }
  }
}

export const isAborted = (ctx: ObservationContext): boolean => ctx.abort.signal.aborted;

export function buildCursorEnvelope(
  cursor: number,
  key: string,
  input: CursorAdvanceInput,
  previousState: ObservedState | undefined,
  atMs: number,
): ObserverEnvelope {
  return {
    cursor,
    key,
    repo: input.repo,
    number: input.number,
    state: input.state,
    previousState,
    headRefOid: input.headRefOid,
    runId: input.runId,
    attempt: input.attempt,
    atMs,
    requiresResponse: false,
    requestsWork: false,
  };
}

export function validateObserverConfig(
  maxBatchSize: number,
  maxConcurrency: number,
  freshTtlMs: number,
  staleTtlMs: number,
): void {
  if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > 100) {
    throw new RangeError("maxBatchSize must be an integer in [1, 100]");
  }
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new RangeError("maxConcurrency must be a positive safe integer");
  }
  if (freshTtlMs < 0 || staleTtlMs < 0) throw new RangeError("Cache TTLs must be nonnegative");
}

export function hasAgedCache(
  cache: ReadonlyMap<string, ObservedItem>,
  repo: string,
  numbers: readonly number[],
  now: number,
  maxAgeMs: number,
): boolean {
  return buildAgedFallback(cache, repo, numbers, now, maxAgeMs) !== undefined;
}

export function buildAgedFallback(
  cache: ReadonlyMap<string, ObservedItem>,
  repo: string,
  numbers: readonly number[],
  now: number,
  maxAgeMs: number,
): ObservedItem[] | undefined {
  const out: ObservedItem[] = [];
  for (const num of numbers) {
    const cached = cache.get(`${repo}#${num}`);
    if (cached !== undefined && Math.max(0, now - cached.fetchedAtMs) < maxAgeMs)
      out.push({ ...cached, stale: true });
  }
  return out.length > 0 ? out : undefined;
}

export function collectCachedPullRequests(
  cache: ReadonlyMap<string, ObservedItem>,
  repo?: string,
): CachedPrEntry[] {
  const out: CachedPrEntry[] = [];
  for (const item of cache.values()) {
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

export class BatchSemaphore {
  readonly #limit: number;
  readonly #waiters: (() => void)[] = [];
  #active = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  async acquire(): Promise<void> {
    if (this.#active < this.#limit) {
      this.#active++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  release(): void {
    const next = this.#waiters.shift();
    if (next !== undefined) next();
    else this.#active--;
  }
}

export type BatchWork = { repo: string; numbers: number[]; meta: Map<number, ObserveTarget> };

export function partitionObserveTargets(
  targets: readonly ObserveTarget[],
  maxBatchSize: number,
  readCache: (target: ObserveTarget) => ObservedItem | undefined,
): { items: ObservedItem[]; batches: BatchWork[] } {
  const byRepo = new Map<string, Map<number, ObserveTarget>>();
  const items: ObservedItem[] = [];
  for (const target of targets) {
    const hit = readCache(target);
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
    for (let i = 0; i < sorted.length; i += maxBatchSize) {
      batches.push({ repo, numbers: sorted.slice(i, i + maxBatchSize), meta: repoMap });
    }
  }
  return { items, batches };
}

export function parseBatchNodes(
  repo: string,
  numbers: readonly number[],
  data: unknown,
  nowMs: number,
  meta?: ReadonlyMap<number, ObserveTarget>,
): ObservedItem[] {
  const repository = isRecord(data) && isRecord(data.repository) ? data.repository : undefined;
  if (repository === undefined) {
    throw new Error(`Invalid forge GraphQL batch response for ${repo}: missing repository`);
  }
  const items: ObservedItem[] = [];
  for (const num of numbers) {
    const alias = `r${num}`;
    if (!Object.hasOwn(repository, alias)) {
      throw new Error(`Invalid forge GraphQL batch response for ${repo}: missing alias ${alias}`);
    }
    const node = repository[alias];
    if (node === null) continue;
    if (!isRecord(node)) {
      throw new Error(`Invalid forge GraphQL batch response for ${repo}: malformed alias ${alias}`);
    }
    items.push(parseBatchNode(repo, num, node, nowMs, meta?.get(num)));
  }
  return items;
}
