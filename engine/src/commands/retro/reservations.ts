// Pure dispatch reservation state machine, matching `orch_retro_reservations.py`.

export const RESERVATION_STATES = ["reserved", "confirmed", "released", "expired"] as const;

export type ReservationState = "unreserved" | (typeof RESERVATION_STATES)[number];
export type ReservationEvent = "reserve" | "confirm" | "release" | "expire";

const TRANSITIONS: Readonly<
  Record<ReservationState, Readonly<Record<ReservationEvent, ReservationState | null>>>
> = {
  unreserved: { reserve: "reserved", confirm: null, release: null, expire: null },
  reserved: { reserve: "reserved", confirm: "confirmed", release: "released", expire: "expired" },
  confirmed: { reserve: "confirmed", confirm: "confirmed", release: "released", expire: null },
  released: { reserve: null, confirm: null, release: "released", expire: null },
  expired: { reserve: null, confirm: null, release: null, expire: "expired" },
};

export type IllegalTransition = {
  readonly state: ReservationState;
  readonly event: ReservationEvent;
};

export function illegalTransition(
  state: ReservationState,
  event: ReservationEvent,
): IllegalTransition {
  return { state, event };
}

export function isIllegalTransition(value: unknown): value is IllegalTransition {
  return typeof value === "object" && value !== null && "state" in value && "event" in value;
}

export function transition(
  state: ReservationState,
  event: ReservationEvent,
): ReservationState | IllegalTransition {
  return TRANSITIONS[state][event] ?? illegalTransition(state, event);
}

export function updated(
  row: Readonly<Record<string, unknown>>,
  event: ReservationEvent,
  now: string,
): Record<string, unknown> | IllegalTransition {
  const target = transition(row.reservation_state as ReservationState, event);
  if (typeof target !== "string") return target;
  const next: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(row)) {
    if (name !== "idempotency_key") next[name] = value;
  }
  next.reservation_state = target;
  next.ts = now;
  return next;
}
