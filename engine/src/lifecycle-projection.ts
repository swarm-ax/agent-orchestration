import type { LifecycleEvent, LifecycleHarness, LifecycleKind } from "./lifecycle-events.ts";

type SessionLifecycleState = "active" | "compacting" | "stopped";

type ProjectedSession = {
  session_id: string;
  harness: LifecycleHarness;
  state: SessionLifecycleState;
  last_ts: string | null;
  event_count: number;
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
  if (ts === null) return null;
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
    case "tool.failure":
    case "friction.observed":
      return current === "compacting" ? "active" : current;
  }
}

export function projectLifecycle(
  events: readonly LifecycleEvent[],
  droppedRows = 0,
): LifecycleProjection {
  const ordered: TimedEvent[] = events
    .map((event, index) => ({ event, index, ms: parseEpochMs(event.ts) }))
    .sort((a, b) => compareInstant(a.ms, a.event.ts, b.ms, b.event.ts) || a.index - b.index);

  const sessionMap = new Map<string, { session: ProjectedSession; lastMs: number | null }>();
  const signatureMap = new Map<string, { sig: SignatureCount; lastMs: number | null }>();

  let failureCount = 0;
  let frictionCount = 0;
  let compactionCount = 0;
  let latestMs: number | null = null;
  let latestTs: string | null = null;

  for (const { event, ms } of ordered) {
    const latest = pickLatest(latestMs, latestTs, ms, event.ts);
    latestMs = latest.ms;
    latestTs = latest.ts;

    const sessionKey = `${event.harness}\0${event.session_id}`;
    const existingSession = sessionMap.get(sessionKey);
    const sessionEntry = existingSession ?? {
      session: {
        session_id: event.session_id,
        harness: event.harness,
        state: "active",
        last_ts: null,
        event_count: 0,
        compaction_count: 0,
        failure_count: 0,
        friction_count: 0,
        last_signature: event.signature,
      },
      lastMs: null as number | null,
    };

    const { session } = sessionEntry;
    session.state = nextState(session.state, event.kind);
    session.event_count += 1;
    session.last_signature = event.signature;
    const sessionLatest = pickLatest(sessionEntry.lastMs, session.last_ts, ms, event.ts);
    sessionEntry.lastMs = sessionLatest.ms;
    session.last_ts = sessionLatest.ts;

    if (event.kind === "context.compact") {
      compactionCount += 1;
      session.compaction_count += 1;
    } else if (event.kind === "tool.failure") {
      failureCount += 1;
      session.failure_count += 1;
    } else if (event.kind === "friction.observed") {
      frictionCount += 1;
      session.friction_count += 1;
    }
    sessionMap.set(sessionKey, sessionEntry);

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

  const sessions = [...sessionMap.values()]
    .map((entry) => entry.session)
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
    event_count: ordered.length,
    session_count: sessions.length,
    failure_count: failureCount,
    friction_count: frictionCount,
    compaction_count: compactionCount,
    sessions,
    signatures,
    latest_ts: latestTs,
    dropped_rows: droppedRows,
  };
}
