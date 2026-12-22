import { createHash } from "node:crypto";

import type { ObserverEnvelope } from "../singleflight/entry.ts";

const dayMs = 86_400_000;

export type PolicyReuse = { readonly id: string; readonly policy: string; readonly atMs: number };
export type ReleaseInfo = {
  readonly repo: string;
  readonly version: string;
  readonly breaking: boolean;
  readonly atMs: number;
};
type DigestScope = { readonly repos?: readonly string[] | undefined };

export type DigestInput = {
  readonly envelopes?: readonly ObserverEnvelope[];
  readonly releases?: readonly ReleaseInfo[];
  readonly policyReuses?: readonly PolicyReuse[];
  readonly scope?: DigestScope;
};

type Informational = { readonly requiresResponse: false; readonly requestsWork: false };
type DigestItem = Informational & {
  readonly id: string;
  readonly kind: "transition" | "release";
  readonly repo: string;
  readonly summary: string;
  readonly atMs: number;
};
type PolicyReuseItem = Informational & PolicyReuse;
/** The only push-eligible record: a breaking release. Non-breaking releases never produce one. */
type PushNotice = Informational & {
  readonly id: string;
  readonly repo: string;
  readonly version: string;
};

export type DigestResult = {
  readonly day: number;
  readonly cap: number;
  readonly items: readonly DigestItem[];
  readonly policyReuses: readonly PolicyReuseItem[];
  readonly suppressed: number;
  readonly pushNotices: readonly PushNotice[];
};

export type OwnerDigestOptions = {
  readonly cap: number;
  readonly nowMs: () => number;
  /** Ids remembered for dedup across days; the oldest are forgotten first. */
  readonly maxSeen?: number;
};

const informational = { requiresResponse: false, requestsWork: false } as const;

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic schedule jitter: a stable offset in [0, spreadMs) derived from the key, so
 * repos spread across the interval without Math.random and every caller computes the same slot.
 */
function scheduleJitterMs(key: string, spreadMs: number): number {
  if (!Number.isSafeInteger(spreadMs) || spreadMs < 1)
    throw new RangeError("spreadMs must be a positive safe integer");
  return createHash("sha256").update(key).digest().readUInt32BE(0) % spreadMs;
}

/** First slot strictly after nowMs on the key's own jittered grid. */
export function nextScheduleMs(
  key: string,
  nowMs: number,
  intervalMs: number,
  spreadMs = intervalMs,
): number {
  const offset = scheduleJitterMs(key, Math.min(spreadMs, intervalMs));
  return (Math.floor((nowMs - offset) / intervalMs) + 1) * intervalMs + offset;
}

function candidates(input: DigestInput, inScope: (repo: string) => boolean) {
  const found: { rank: number; item: DigestItem; release?: ReleaseInfo }[] = [];
  for (const e of input.envelopes ?? []) {
    // Transition-only: an envelope that restates its previous state is not an event.
    if (e.previousState === e.state || !inScope(e.repo)) continue;
    const summary = `${e.repo}#${e.number} ${e.previousState ?? "new"} -> ${e.state}`;
    found.push({
      rank: 1,
      item: {
        id: `t:${e.key}:${e.state}`,
        kind: "transition",
        repo: e.repo,
        summary,
        atMs: e.atMs,
        ...informational,
      },
    });
  }
  for (const r of input.releases ?? []) {
    if (!inScope(r.repo)) continue;
    const item: DigestItem = {
      id: `r:${r.repo}:${r.version}`,
      kind: "release",
      repo: r.repo,
      summary: `${r.repo} ${r.version}${r.breaking ? " (breaking)" : ""}`,
      atMs: r.atMs,
      ...informational,
    };
    found.push({ rank: r.breaking ? 0 : 2, item, release: r });
  }
  return found.toSorted(
    (a, b) => a.rank - b.rank || a.item.atMs - b.item.atMs || compare(a.item.id, b.item.id),
  );
}

export class OwnerDigest {
  readonly #cap: number;
  readonly #nowMs: () => number;
  readonly #maxSeen: number;
  readonly #seen = new Set<string>();
  readonly #seenPolicy = new Set<string>();
  #day = -1;
  #sentToday = 0;

  constructor(options: OwnerDigestOptions) {
    const maxSeen = options.maxSeen ?? 4096;
    if (!Number.isSafeInteger(options.cap) || options.cap < 0)
      throw new RangeError("cap must be a nonnegative safe integer");
    if (!Number.isSafeInteger(maxSeen) || maxSeen < 1)
      throw new RangeError("maxSeen must be a positive safe integer");
    this.#cap = options.cap;
    this.#nowMs = options.nowMs;
    this.#maxSeen = maxSeen;
  }

  #remember(seen: Set<string>, id: string): void {
    seen.add(id);
    if (seen.size > this.#maxSeen) {
      const oldest = seen.values().next();
      if (oldest.done !== true) seen.delete(oldest.value);
    }
  }

  /**
   * Items hold at most `cap` entries per UTC day across calls. Policy reuses are an audit
   * list and are never capped or dropped. Only emitted ids are remembered, so a suppressed
   * item stays eligible the next day.
   */
  collect(input: DigestInput, nowMs: number = this.#nowMs()): DigestResult {
    // A clock that steps back never reopens the day's cap.
    const day = Math.max(this.#day, Math.floor(nowMs / dayMs));
    if (day > this.#day) {
      this.#day = day;
      this.#sentToday = 0;
    }
    const repos = input.scope?.repos;
    const inScope = (repo: string) => repos === undefined || repos.includes(repo);
    const items: DigestItem[] = [];
    const notices: PushNotice[] = [];
    let suppressed = 0;
    // Decide novelty before remembering anything, so eviction cannot resurrect a batch peer.
    const ids = new Set<string>();
    const fresh = candidates(input, inScope).filter(({ item }) => {
      if (this.#seen.has(item.id) || ids.has(item.id)) return false;
      ids.add(item.id);
      return true;
    });
    for (const { item, release } of fresh) {
      if (this.#sentToday >= this.#cap) {
        suppressed++;
        continue;
      }
      this.#sentToday++;
      this.#remember(this.#seen, item.id);
      items.push(item);
      // Notices come from emitted, deduplicated items, so a repeated release notifies once.
      if (release?.breaking === true)
        notices.push({ id: item.id, repo: item.repo, version: release.version, ...informational });
    }
    // Policy reuses are listed once (bounded memory) and never count against the cap.
    const policyIds = new Set<string>();
    const policyReuses = (input.policyReuses ?? [])
      .filter((p) => {
        if (this.#seenPolicy.has(p.id) || policyIds.has(p.id)) return false;
        policyIds.add(p.id);
        return true;
      })
      .toSorted((a, b) => a.atMs - b.atMs || compare(a.id, b.id))
      .map((p) => ({ id: p.id, policy: p.policy, atMs: p.atMs, ...informational }));
    for (const id of policyIds) this.#remember(this.#seenPolicy, id);
    return { day, cap: this.#cap, items, policyReuses, suppressed, pushNotices: notices };
  }
}
