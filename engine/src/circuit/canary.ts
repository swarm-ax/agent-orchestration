import { randomUUID } from "node:crypto";

export type CircuitPhase = "CLOSED" | "OPEN" | "HALF_OPEN";
type Ms = number;
export type CanaryTicket = { ticketId: string; pool: string; issuedAtMs: Ms; expiresAtMs: Ms };
export type PoolCircuit = {
  phase: CircuitPhase;
  cooldownUntilMs: number;
  failures: number;
  ticket: CanaryTicket | null;
};
export type CanaryConfig = { enabled: boolean; ticketTtlMs: number; maxCooldownMs: number };
type Step<T> = { state: PoolCircuit; result: T };
export type CircuitStore = {
  update<T>(pool: string, nowMs: Ms, fn: (state: PoolCircuit) => Step<T>): T;
};
type FallbackReason = "cooldown-open" | "canary-active";
export type SelectDecision =
  | { decision: "allow" }
  | { decision: "canary"; ticket: CanaryTicket; reclaimed: boolean }
  | { decision: "fallback"; reason: FallbackReason; retryAfterMs: number };
type Rejection = "no-canary" | "stale-ticket" | "expired-ticket";
export type CompleteInput = {
  pool: string;
  ticketId: string;
  outcome: "ok" | "quota" | "error";
  nowMs: number;
  nextCooldownMs: number;
};
export type CompleteResult =
  | { accepted: true; phase: CircuitPhase; cooldownUntilMs: number }
  | { accepted: false; reason: Rejection };

export const DEFAULT_TICKET_TTL_MS = 300_000;
export const DEFAULT_MAX_COOLDOWN_MS = 86_400_000;
const IDLE = { cooldownUntilMs: 0, failures: 0, ticket: null };
export const CLOSED: PoolCircuit = { phase: "CLOSED", ...IDLE };

function safeInt(value: number, name: string, min = 0): number {
  if (!Number.isSafeInteger(value) || value < min)
    throw new RangeError(`${name} must be a safe integer >= ${min}`);
  return value;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function positiveScaled(value: unknown, scale: number, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value * scale) && value > 0
    ? value * scale
    : fallback;
}

export function resolveCanaryConfig(
  preferences: unknown,
  env: Readonly<Record<string, string | undefined>>,
): CanaryConfig {
  const circuit = record(record(preferences).circuit);
  return {
    enabled: circuit.canary_mode === "on" && env.AO_CANARY !== "0",
    ticketTtlMs: positiveScaled(circuit.canary_ticket_ttl_seconds, 1000, DEFAULT_TICKET_TTL_MS),
    maxCooldownMs: positiveScaled(
      circuit.canary_max_cooldown_minutes,
      60_000,
      DEFAULT_MAX_COOLDOWN_MS,
    ),
  };
}

const fallback = (reason: FallbackReason, untilMs: number, nowMs: number) =>
  ({ decision: "fallback", reason, retryAfterMs: untilMs - nowMs }) as const;

export function selectPool(
  store: CircuitStore,
  pool: string,
  nowMs: number,
  config: CanaryConfig,
): SelectDecision {
  safeInt(nowMs, "nowMs");
  if (config.enabled) safeInt(config.ticketTtlMs, "ticketTtlMs", 1);
  return store.update<SelectDecision>(pool, nowMs, (state) => {
    if (state.phase === "CLOSED") return { state, result: { decision: "allow" } as const };
    if (nowMs < state.cooldownUntilMs)
      return { state, result: fallback("cooldown-open", state.cooldownUntilMs, nowMs) };
    if (!config.enabled) return { state, result: { decision: "allow" } as const };
    const live = state.phase === "HALF_OPEN" ? state.ticket : null;
    if (live !== null && nowMs < live.expiresAtMs)
      return { state, result: fallback("canary-active", live.expiresAtMs, nowMs) };
    const ticket = {
      ticketId: randomUUID(),
      pool,
      issuedAtMs: nowMs,
      expiresAtMs: safeInt(nowMs + config.ticketTtlMs, "expiresAtMs"),
    };
    return {
      state: { ...state, phase: "HALF_OPEN", ticket },
      result: { decision: "canary", ticket, reclaimed: state.phase === "HALF_OPEN" },
    };
  });
}

export function tripCircuit(
  store: CircuitStore,
  pool: string,
  nowMs: number,
  cooldownUntilMs: number,
): void {
  safeInt(nowMs, "nowMs");
  safeInt(cooldownUntilMs, "cooldownUntilMs");
  store.update(pool, nowMs, (state) => ({
    state: {
      phase: "OPEN",
      cooldownUntilMs,
      failures: state.phase === "CLOSED" ? 0 : state.failures,
      ticket: null,
    },
    result: undefined,
  }));
}

export function closeCircuit(store: CircuitStore, pool: string, nowMs: Ms): void {
  safeInt(nowMs, "nowMs");
  store.update(pool, nowMs, () => ({ state: CLOSED, result: undefined }));
}

export function completeCanary(
  store: CircuitStore,
  input: CompleteInput,
  config: Pick<CanaryConfig, "maxCooldownMs">,
): CompleteResult {
  safeInt(input.nowMs, "nowMs");
  safeInt(input.nextCooldownMs, "nextCooldownMs");
  safeInt(config.maxCooldownMs, "maxCooldownMs");
  return store.update(input.pool, input.nowMs, (state): Step<CompleteResult> => {
    const ticket = state.phase === "HALF_OPEN" ? state.ticket : null;
    const reject = (reason: Rejection) => ({
      state,
      result: { accepted: false, reason } as const,
    });
    if (ticket === null) return reject("no-canary");
    if (ticket.ticketId !== input.ticketId) return reject("stale-ticket");
    if (input.nowMs >= ticket.expiresAtMs) return reject("expired-ticket");
    if (input.outcome === "ok")
      return { state: CLOSED, result: { accepted: true, phase: "CLOSED", cooldownUntilMs: 0 } };
    const grown = input.nextCooldownMs * 2 ** Math.min(state.failures, 30);
    const wait = Math.min(config.maxCooldownMs, grown);
    const cooldownUntilMs = safeInt(input.nowMs + wait, "cooldownUntilMs");
    const failures = input.outcome === "quota" ? state.failures + 1 : state.failures;
    return {
      state: { phase: "OPEN", cooldownUntilMs, failures, ticket: null },
      result: { accepted: true, phase: "OPEN", cooldownUntilMs },
    };
  });
}

export function createMemoryCircuitStore(): CircuitStore {
  const pools = new Map<string, PoolCircuit>();
  return {
    update(pool, _nowMs, fn) {
      const { state, result } = fn(pools.get(pool) ?? CLOSED);
      pools.set(pool, state);
      return result;
    },
  };
}
