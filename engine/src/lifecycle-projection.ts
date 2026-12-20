import type { LifecycleEvent, LifecycleHarness, LifecycleKind } from "./lifecycle-events.ts";
import { isValidIsoTimestamp } from "./lifecycle-sanitize.ts";

type SessionLifecycleState = "active" | "compacting" | "stopped";

type ProjectedSession = {
  session_id: string;
  harness: LifecycleHarness;
  state: SessionLifecycleState;
  last_kind: LifecycleKind;
  last_ts: string | null;
  event_count: number;
  turn_stop_count: number;
  compaction_count: number;
  failure_count: number;
  friction_count: number;
  last_signature: string;
};

type SignatureCount = {
  signature: string;
  kind: LifecycleKind;
  count: number;
  last_ts: string | null;
};

export type LifecycleProjection = {
  schema: 1;
  event_count: number;
  session_count: number;
  turn_stop_count: number;
  failure_count: number;
  friction_count: number;
  compaction_count: number;
  sessions: ProjectedSession[];
  signatures: SignatureCount[];
  latest_ts: string | null;
  dropped_rows: number;
};

type TimedEvent = {
  event: LifecycleEvent;
  index: number;
  ms: number | null;
};

function parseEpochMs(ts: string | null): number | null {
  if (ts === null || !isValidIsoTimestamp(ts)) return null;
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? null : parsed;
}

function compareInstant(
  aMs: number | null,
  aTs: string | null,
  bMs: number | null,
  bTs: string | null,
): number {
  if (aMs === null && bMs === null) return 0;
  if (aMs === null) return 1;
  if (bMs === null) return -1;
  if (aMs !== bMs) return aMs < bMs ? -1 : 1;
  if (aTs === bTs) return 0;
  if (aTs === null) return 1;
  if (bTs === null) return -1;
  return aTs < bTs ? -1 : 1;
}

function pickLatest(
  currentMs: number | null,
  currentTs: string | null,
  nextMs: number | null,
  nextTs: string | null,
): { ms: number | null; ts: string | null } {
  if (nextMs === null || nextTs === null) return { ms: currentMs, ts: currentTs };
  if (currentMs === null || compareInstant(currentMs, currentTs, nextMs, nextTs) < 0) {
    return { ms: nextMs, ts: nextTs };
  }
  return { ms: currentMs, ts: currentTs };
}

function nextState(current: SessionLifecycleState, kind: LifecycleKind): SessionLifecycleState {
  switch (kind) {
    case "session.start":
      return "active";
    case "context.compact":
      return "compacting";
    case "session.stop":
      return "stopped";
    case "subagent.stop":
      return current;
    case "turn.stop":
    case "tool.failure":
    case "friction.observed":
      return current === "compacting" ? "active" : current;
  }
}

function foldSession(items: readonly TimedEvent[]): ProjectedSession {
  const allTimestamped = items.every((item) => item.ms !== null);
  const ordered = allTimestamped
    ? [...items].sort(
        (a, b) => compareInstant(a.ms, a.event.ts, b.ms, b.event.ts) || a.index - b.index,
      )
    : items;

  const first = ordered[0];
  if (first === undefined) {
    throw new Error("cannot fold empty session");
  }

  let state: SessionLifecycleState = "active";
  let lastKind: LifecycleKind = first.event.kind;
  let lastSignature = first.event.signature;
  let lastMs: number | null = null;
  let lastTs: string | null = null;
  let turnStopCount = 0;
  let compactionCount = 0;
  let failureCount = 0;
  let frictionCount = 0;

  for (const { event, ms } of ordered) {
    state = nextState(state, event.kind);
    lastKind = event.kind;
    lastSignature = event.signature;
    const latest = pickLatest(lastMs, lastTs, ms, event.ts);
    lastMs = latest.ms;
    lastTs = latest.ts;

    if (event.kind === "turn.stop") turnStopCount += 1;
    else if (event.kind === "context.compact") compactionCount += 1;
    else if (event.kind === "tool.failure") failureCount += 1;
    else if (event.kind === "friction.observed") frictionCount += 1;
  }

  return {
    session_id: first.event.session_id,
    harness: first.event.harness,
    state,
    last_kind: lastKind,
    last_ts: lastTs,
    event_count: ordered.length,
    turn_stop_count: turnStopCount,
    compaction_count: compactionCount,
    failure_count: failureCount,
    friction_count: frictionCount,
    last_signature: lastSignature,
  };
}

export function projectLifecycle(
  events: readonly LifecycleEvent[],
  droppedRows = 0,
): LifecycleProjection {
  const sessionBuckets = new Map<string, TimedEvent[]>();
  const signatureMap = new Map<string, { sig: SignatureCount; lastMs: number | null }>();

  let turnStopCount = 0;
  let failureCount = 0;
  let frictionCount = 0;
  let compactionCount = 0;
  let latestMs: number | null = null;
  let latestTs: string | null = null;

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    const ms = parseEpochMs(event.ts);

    const latest = pickLatest(latestMs, latestTs, ms, event.ts);
    latestMs = latest.ms;
    latestTs = latest.ts;

    const sessionKey = `${event.harness}\0${event.session_id}`;
    const bucket = sessionBuckets.get(sessionKey);
    if (bucket !== undefined) bucket.push({ event, index, ms });
    else sessionBuckets.set(sessionKey, [{ event, index, ms }]);

    if (event.kind === "turn.stop") turnStopCount += 1;
    else if (event.kind === "context.compact") compactionCount += 1;
    else if (event.kind === "tool.failure") failureCount += 1;
    else if (event.kind === "friction.observed") frictionCount += 1;

    const existingSig = signatureMap.get(event.signature);
    const sigEntry = existingSig ?? {
      sig: {
        signature: event.signature,
        kind: event.kind,
        count: 0,
        last_ts: null,
      },
      lastMs: null as number | null,
    };
    sigEntry.sig.count += 1;
    const sigLatest = pickLatest(sigEntry.lastMs, sigEntry.sig.last_ts, ms, event.ts);
    sigEntry.lastMs = sigLatest.ms;
    sigEntry.sig.last_ts = sigLatest.ts;
    signatureMap.set(event.signature, sigEntry);
  }

  const sessions = [...sessionBuckets.values()]
    .map((items) => foldSession(items))
    .sort((a, b) => {
      if (a.session_id !== b.session_id) return a.session_id < b.session_id ? -1 : 1;
      return a.harness < b.harness ? -1 : a.harness > b.harness ? 1 : 0;
    });
  const signatures = [...signatureMap.values()]
    .map((entry) => entry.sig)
    .sort(
      (a, b) =>
        b.count - a.count || (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0),
    );

  return {
    schema: 1,
    event_count: events.length,
    session_count: sessions.length,
    turn_stop_count: turnStopCount,
    failure_count: failureCount,
    friction_count: frictionCount,
    compaction_count: compactionCount,
    sessions,
    signatures,
    latest_ts: latestTs,
    dropped_rows: droppedRows,
  };
}
