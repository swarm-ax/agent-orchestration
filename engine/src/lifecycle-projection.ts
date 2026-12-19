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
};

function compareNullableTs(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

function nextState(current: SessionLifecycleState, kind: LifecycleKind): SessionLifecycleState {
  switch (kind) {
    case "session.start":
      return "active";
    case "context.compact":
      return "compacting";
    case "session.stop":
      return "stopped";
    case "tool.failure":
    case "friction.observed":
      return current === "compacting" ? "active" : current;
  }
}

export function projectLifecycle(events: readonly LifecycleEvent[]): LifecycleProjection {
  const ordered = events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => compareNullableTs(a.event.ts, b.event.ts) || a.index - b.index);

  const sessionMap = new Map<string, ProjectedSession>();
  const signatureMap = new Map<string, SignatureCount>();

  let failureCount = 0;
  let frictionCount = 0;
  let compactionCount = 0;
  let latestTs: string | null = null;

  for (const { event } of ordered) {
    if (event.ts !== null && (latestTs === null || event.ts > latestTs)) {
      latestTs = event.ts;
    }

    const existingSession = sessionMap.get(event.session_id);
    const session: ProjectedSession = existingSession ?? {
      session_id: event.session_id,
      harness: event.harness,
      state: "active",
      last_ts: null,
      event_count: 0,
      compaction_count: 0,
      failure_count: 0,
      friction_count: 0,
      last_signature: event.signature,
    };

    session.harness = event.harness;
    session.state = nextState(session.state, event.kind);
    session.event_count += 1;
    session.last_signature = event.signature;
    if (event.ts !== null && (session.last_ts === null || event.ts > session.last_ts)) {
      session.last_ts = event.ts;
    }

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
    sessionMap.set(event.session_id, session);

    const existingSig = signatureMap.get(event.signature);
    const sig: SignatureCount = existingSig ?? {
      signature: event.signature,
      kind: event.kind,
      count: 0,
      last_ts: null,
    };
    sig.count += 1;
    if (event.ts !== null && (sig.last_ts === null || event.ts > sig.last_ts)) {
      sig.last_ts = event.ts;
    }
    signatureMap.set(event.signature, sig);
  }

  const sessions = [...sessionMap.values()].sort((a, b) =>
    a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0,
  );
  const signatures = [...signatureMap.values()].sort(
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
  };
}
