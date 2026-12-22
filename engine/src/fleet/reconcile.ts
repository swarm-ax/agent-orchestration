import type {
  BatchObserver,
  ObservedItem,
  ObservedState,
  ObserveTarget,
  ObserverTelemetry,
} from "../singleflight/entry.ts";

export type ReconcileWanted = Readonly<Record<string, readonly number[]>>;
/** The `AO_FORGE_OBSERVER_CACHE` entry shape that orch_item_refs.py already reads. */
type ReconcileEntry = {
  readonly state: ObservedState;
  readonly ts: string;
  readonly stale: boolean;
};
export type ReconcileResult =
  | {
      readonly fallback: true;
      readonly reason: "observer-off" | "no-forge-token" | "observer-capacity";
    }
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
  /** Repositories in flight at once (AO_FLEET_OBSERVER_CONCURRENCY). */
  readonly concurrency: number;
  /** False when the P0 reserve leaves a board read no token (AO_FLEET_OBSERVER_CAPACITY=1). */
  readonly boardAdmitted: boolean;
  readonly nowMs?: () => number;
};

const entry = ({ state, fetchedAtMs, stale }: ObservedItem): ReconcileEntry => ({
  state,
  ts: new Date(fetchedAtMs).toISOString(),
  stale,
});

// Board only: one batched read per repo, aged cache on BUSY; failed or late refs are missing.
export async function reconcileFleet(
  deps: ReconcileDeps,
  wanted: ReconcileWanted,
  timeoutMs: number,
  signal?: AbortSignal, // the caller left or the daemon stops: end now, like the deadline
): Promise<ReconcileResult> {
  if (!deps.enabled) return { fallback: true, reason: "observer-off" };
  if (deps.token === undefined) return { fallback: true, reason: "no-forge-token" };
  if (!deps.boardAdmitted) return { fallback: true, reason: "observer-capacity" };
  const nowMs = deps.nowMs ?? Date.now;
  const startedMs = nowMs();
  const answered = new Map<string, Set<number>>(); // the refs each repo answered
  const queue = Object.entries(wanted);
  let done = false;
  const stop = new AbortController();
  const reconcileRepo = async ([repo, numbers]: [string, readonly number[]]) => {
    try {
      const { items } = await deps.observer.observe(
        numbers.map((number): ObserveTarget => ({ repo, number })),
        { mode: "board", deadline: stop.signal },
      );
      answered.set(repo, new Set(items.map((item) => item.number)));
    } catch {
      // each repo fails alone: its refs are reported missing
    }
  };
  const worker = async () => {
    for (let next = queue.shift(); next !== undefined && !done; next = queue.shift())
      await reconcileRepo(next);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let leave = () => undefined as unknown;
  const deadline = new Promise<true>((resolve) => {
    timer = setTimeout(resolve, timeoutMs, true);
    leave = () => resolve(true);
    if (signal?.aborted === true) leave();
    signal?.addEventListener("abort", leave, { once: true });
  });
  const workers = Array.from({ length: Math.min(deps.concurrency, queue.length) }, worker);
  const timedOut =
    (await Promise.race([Promise.all(workers).then(() => false), deadline])) === true;
  done = true;
  stop.abort();
  clearTimeout(timer);
  signal?.removeEventListener("abort", leave);
  // Aborted reads leave at once (microtasks): let in-flight repos keep what they already have.
  await Promise.race([Promise.all(workers), new Promise((resolve) => setImmediate(resolve))]);
  const states: Record<string, Record<string, ReconcileEntry>> = {};
  const missing: Record<string, number[]> = {};
  for (const [repo, numbers] of Object.entries(wanted)) {
    const entries: Record<string, ReconcileEntry> = {};
    const absent: number[] = [];
    for (const number of [...new Set(numbers)].sort((a, b) => a - b)) {
      // An answered ref by its age now, the newest observation first (R6 across repos, R1-1).
      const known = answered.get(repo)?.has(number) === true;
      const item = known ? deps.observer.known(repo, number) : undefined;
      if (item === undefined) absent.push(number);
      else entries[String(number)] = entry(item);
    }
    if (absent.length > 0) missing[repo] = absent;
    if (Object.keys(entries).length > 0) states[repo] = entries;
  }
  const { cursor } = deps.observer.getCursor();
  const telemetry = deps.observer.telemetry();
  const elapsedMs = nowMs() - startedMs;
  return { fallback: false, states, missing, timedOut, cursor, elapsedMs, telemetry };
}
