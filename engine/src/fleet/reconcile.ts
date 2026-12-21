import {
  ForgeRateLimitError,
  type BatchObserver,
  type ObservedState,
  type ObserverTelemetry,
} from "../singleflight/entry.ts";
import type { CapacityLedger } from "./capacity.ts";

export type ReconcileWanted = Readonly<Record<string, readonly number[]>>;
/** The `AO_FORGE_OBSERVER_CACHE` entry shape that orch_item_refs.py already reads. */
export type ReconcileEntry = {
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
  readonly nowMs?: () => number;
};

/**
 * Board reconciliation through the shared observer: one batched read per repo, bounded
 * concurrency, aged cache on BUSY (stale: true) and a transition cursor. It never serves
 * land-check, so freshness-critical `live:` revalidation is untouched. Each repo fails alone;
 * at the deadline unanswered refs are reported missing. Outcomes feed measured contention.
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
  const jobs = Object.entries(wanted).map(async ([repo, numbers]) => {
    const targets = numbers.map((number) => ({ repo, number }));
    try {
      const { items } = await deps.observer.observe(targets, { mode: "board" });
      const entries: Record<string, ReconcileEntry> = {};
      for (const item of items) {
        const ts = new Date(item.fetchedAtMs).toISOString();
        entries[String(item.number)] = { state: item.state, ts, stale: item.stale };
      }
      answered.set(repo, entries);
      deps.capacity.observe(
        repo,
        items.some((item) => item.stale),
      );
    } catch (error) {
      deps.capacity.observe(repo, error instanceof ForgeRateLimitError);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<true>((resolve) => {
    timer = setTimeout(resolve, timeoutMs, true);
  });
  const timedOut = (await Promise.race([Promise.all(jobs).then(() => false), deadline])) === true;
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
  return {
    fallback: false,
    states,
    missing,
    timedOut,
    cursor,
    elapsedMs: nowMs() - startedMs,
    telemetry,
  };
}
