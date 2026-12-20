import { compareText, observationKey, present } from "./identity.ts";
import type { Decision, Observation } from "./model.ts";

type Event = {
  readonly domain: string;
  readonly id: string;
  readonly version: number;
} & (
  | { readonly kind: "decision"; readonly decision: Decision }
  | { readonly kind: "observation"; readonly observation: Observation }
);

type Journal = {
  readonly domain: string;
  readonly revision: number;
  readonly events: readonly Event[];
};

type Result =
  | {
      readonly ok: true;
      readonly outcome: "applied" | "duplicate" | "superseded";
      readonly journal: Journal;
    }
  | {
      readonly ok: false;
      readonly error: "invalid_event" | "event_conflict" | "revision_conflict";
      readonly journal: Journal;
    };

function stream(event: Event): string {
  switch (event.kind) {
    case "decision":
      return JSON.stringify([event.kind, event.decision.key]);
    case "observation":
      return event.kind;
  }
}

function payload(event: Event): string {
  switch (event.kind) {
    case "decision": {
      const { key, authority, expiresAtMs, verdict } = event.decision;
      return JSON.stringify([key, authority, expiresAtMs, verdict]);
    }
    case "observation":
      return observationKey(event.observation);
  }
}

export function applyEvent(journal: Journal, expectedRevision: number, event: Event): Result {
  if (
    event.domain !== journal.domain ||
    !present(event.domain) ||
    !present(event.id) ||
    !Number.isSafeInteger(event.version) ||
    event.version < 1 ||
    !Number.isSafeInteger(journal.revision + 1)
  ) {
    return { ok: false, error: "invalid_event", journal };
  }
  const key = stream(event);
  const duplicate = journal.events.find((entry) => entry.id === event.id);
  if (duplicate) {
    return stream(duplicate) === key &&
      duplicate.version === event.version &&
      payload(duplicate) === payload(event)
      ? { ok: true, outcome: "duplicate", journal }
      : { ok: false, error: "event_conflict", journal };
  }
  const previous = journal.events.find(
    (entry) => stream(entry) === key && entry.version === event.version,
  );
  if (previous) {
    return { ok: false, error: "event_conflict", journal };
  }
  if (expectedRevision !== journal.revision)
    return { ok: false, error: "revision_conflict", journal };

  const superseded = journal.events.some(
    (entry) => stream(entry) === key && entry.version > event.version,
  );
  const events = [...journal.events, event].sort(
    (first, second) => compareText(stream(first), stream(second)) || first.version - second.version,
  );
  return {
    ok: true,
    outcome: superseded ? "superseded" : "applied",
    journal: { ...journal, revision: journal.revision + 1, events },
  };
}

export function replayView(journal: Journal): {
  readonly decisions: readonly Decision[];
  readonly observation: Observation | null;
} {
  const latest = new Map<string, Event>();
  for (const event of journal.events) {
    const key = stream(event);
    if ((latest.get(key)?.version ?? 0) < event.version) latest.set(key, event);
  }
  const decisions: Decision[] = [];
  let observation: Observation | null = null;
  for (const event of latest.values()) {
    switch (event.kind) {
      case "decision":
        decisions.push(event.decision);
        break;
      case "observation":
        observation = event.observation;
        break;
    }
  }
  decisions.sort((first, second) => compareText(first.key, second.key));
  return { decisions, observation };
}
