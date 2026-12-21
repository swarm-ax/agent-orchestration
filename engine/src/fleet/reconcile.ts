import type {
  BatchObserver,
  ObservedState,
  ObserveTarget,
  ObserverTelemetry,
} from "../singleflight/entry.ts";
// Not through entry.ts: its ForgeClient value export would pull Singleflight into the native build.
import { ForgeRateLimitError } from "../singleflight/forge-graphql.ts";
import type { CapacityLedger } from "./capacity.ts";

export type ReconcileWanted = Readonly<Record<string, readonly number[]>>;
/** The `AO_FORGE_OBSERVER_CACHE` entry shape that orch_item_refs.py already reads. */
type ReconcileEntry = {
  readonly state: ObservedState;
  readonly ts: string;
  readonly stale: boolean;
};
export type ReconcileResult =
  | { readonly fallback: true; readonly reason: "observer-off" | "no-forge-token" }
  | {
      readonly fallback: false;
      readonly states: Record<string, Record<string, ReconcileEntry>>;
      /** Refs without an answer (forge error, deleted ref, deadline): the caller fetches them. */
      readonly missing: Record<string, number[]>;
      readonly timedOut: boolean;
      readonly cursor: number;
      readonly elapsedMs: number;
      readonly telemetry: ObserverTelemetry;
    };

export type ReconcileDeps = {
  readonly observer: BatchObserver;
  readonly enabled: boolean;
  readonly token: string | undefined;
  readonly capacity: CapacityLedger;
  /** Repositories in flight at once (AO_FLEET_OBSERVER_CONCURRENCY). */
  readonly concurrency: number;
  readonly nowMs?: () => number;
};

/**
 * Board reconciliation through the shared observer: one batched read per repo, bounded
 * concurrency, aged cache on BUSY (stale: true) and a transition cursor. It never serves
 * land-check, so freshness-critical `live:` revalidation is untouched. Each repo fails alone.
 * At the deadline unstarted repos are skipped and every unanswered ref is reported missing.
 * Capacity learns only from live forge answers: a rate limit halves the repo's slots, a fresh
 * answer adds one back; cache hits, aged answers and other errors change nothing.
 */
export async function reconcileFleet(
  deps: ReconcileDeps,
  wanted: ReconcileWanted,
  timeoutMs: number,
): Promise<ReconcileResult> {
  if (!deps.enabled) return { fallback: true, reason: "observer-off" };
  if (deps.token === undefined) return { fallback: true, reason: "no-forge-token" };
  const nowMs = deps.nowMs ?? Date.now;
  const startedMs = nowMs();
  const answered = new Map<string, Record<string, ReconcileEntry>>();
  const queue = Object.entries(wanted);
  let done = false;
  const reconcileRepo = async ([repo, numbers]: [string, readonly number[]]) => {
    try {
      const { items } = await deps.observer.observe(
        numbers.map((number): ObserveTarget => ({ repo, number })),
        { mode: "board" },
      );
      const entries: Record<string, ReconcileEntry> = {};
      for (const item of items) {
        const ts = new Date(item.fetchedAtMs).toISOString();
        entries[String(item.number)] = { state: item.state, ts, stale: item.stale };
      }
      answered.set(repo, entries);
      const live = items.some((item) => !item.stale && item.fetchedAtMs >= startedMs);
      if (live && !done && !items.some((item) => item.stale)) deps.capacity.observe(repo, false);
    } catch (error) {
      if (error instanceof ForgeRateLimitError && !done) deps.capacity.observe(repo, true);
    }
  };
  const worker = async () => {
    for (let next = queue.shift(); next !== undefined && !done; next = queue.shift())
      await reconcileRepo(next);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<true>((resolve) => {
    timer = setTimeout(resolve, timeoutMs, true);
  });
  const workers = Array.from({ length: Math.min(deps.concurrency, queue.length) }, worker);
  const timedOut =
    (await Promise.race([Promise.all(workers).then(() => false), deadline])) === true;
  done = true;
  clearTimeout(timer);
  const states: Record<string, Record<string, ReconcileEntry>> = {};
  const missing: Record<string, number[]> = {};
  for (const [repo, numbers] of Object.entries(wanted)) {
    const entries = answered.get(repo) ?? {};
    if (Object.keys(entries).length > 0) states[repo] = { ...entries };
    const absent = [...new Set(numbers)].filter((n) => !Object.hasOwn(entries, String(n)));
    if (absent.length > 0) missing[repo] = absent.sort((a, b) => a - b);
  }
  const { cursor } = deps.observer.getCursor();
  const telemetry = deps.observer.telemetry();
  const elapsedMs = nowMs() - startedMs;
  return { fallback: false, states, missing, timedOut, cursor, elapsedMs, telemetry };
}
