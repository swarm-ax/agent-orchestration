import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import fc from "fast-check";

import { openStateStore } from "../state-store/entry.ts";
import {
  closeCircuit,
  completeCanary,
  createMemoryCircuitStore,
  createSqliteCircuitStore,
  resolveCanaryConfig,
  selectPool,
  tripCircuit,
  type CanaryConfig,
  type CanaryTicket,
  type CircuitStore,
  type PoolCircuit,
} from "./entry.ts";

const ON: CanaryConfig = { enabled: true, ticketTtlMs: 1000, maxCooldownMs: 60_000 };
const OFF: CanaryConfig = { ...ON, enabled: false };
const T0 = 1_000_000;

function sqliteStore(t: TestContext): CircuitStore {
  const root = mkdtempSync(join(tmpdir(), "circuit-canary-"));
  const state = openStateStore(join(root, "state.sqlite"));
  t.after(() => {
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  return createSqliteCircuitStore(state);
}

const peek = (store: CircuitStore, pool: string, nowMs: number): PoolCircuit =>
  store.update(pool, nowMs, (state) => ({ state, result: state }));

function canaryOf(store: CircuitStore, pool: string, nowMs: number, config = ON): CanaryTicket {
  const decision = selectPool(store, pool, nowMs, config);
  if (decision.decision !== "canary") assert.fail(`expected canary, got ${decision.decision}`);
  return decision.ticket;
}

for (const [name, make] of [
  ["memory", () => createMemoryCircuitStore()],
  ["sqlite", sqliteStore],
] as const) {
  void test(`${name}: 64 simultaneous selects at cooldown expiry give one canary and 63 fallbacks`, (t) => {
    const store = make(t);
    tripCircuit(store, "pool", T0, T0 + 5000);
    const early = Array.from({ length: 64 }, () => selectPool(store, "pool", T0 + 4999, ON));
    assert.ok(early.every((d) => d.decision === "fallback" && d.reason === "cooldown-open"));
    const decisions = Array.from({ length: 64 }, () => selectPool(store, "pool", T0 + 5000, ON));
    const canaries = decisions.filter((d) => d.decision === "canary");
    const fallbacks = decisions.filter((d) => d.decision === "fallback");
    assert.equal(canaries.length, 1);
    assert.equal(fallbacks.length, 63);
    assert.ok(fallbacks.every((d) => d.reason === "canary-active" && d.retryAfterMs === 1000));
    const ids = new Set(canaries.map((d) => d.ticket.ticketId));
    assert.equal(ids.size, 1);
  });

  void test(`${name}: pools are independent`, (t) => {
    const store = make(t);
    tripCircuit(store, "a", T0, T0);
    assert.equal(selectPool(store, "a", T0, ON).decision, "canary");
    assert.equal(selectPool(store, "b", T0, ON).decision, "allow");
  });
}

void test("completion: ok closes, quota backs off exponentially up to the ceiling, error keeps it open", () => {
  const store = createMemoryCircuitStore();
  tripCircuit(store, "p", T0, T0 + 10);
  let now = T0 + 10;
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    const ticket = canaryOf(store, "p", now);
    const done = completeCanary(
      store,
      {
        pool: "p",
        ticketId: ticket.ticketId,
        outcome: "quota",
        nowMs: now,
        nextCooldownMs: 10_000,
      },
      ON,
    );
    assert.equal(done.accepted && done.phase, "OPEN");
    const state = peek(store, "p", now);
    const wait = state.cooldownUntilMs - now;
    waits.push(wait);
    assert.equal(selectPool(store, "p", now + wait - 1, ON).decision, "fallback");
    now = state.cooldownUntilMs;
  }
  assert.deepEqual(waits, [10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  const ticket = canaryOf(store, "p", now);
  const err = completeCanary(
    store,
    { pool: "p", ticketId: ticket.ticketId, outcome: "error", nowMs: now, nextCooldownMs: 5 },
    ON,
  );
  assert.equal(err.accepted && err.phase, "OPEN");
  assert.equal(peek(store, "p", now).failures, 6, "error neither closes nor grows the backoff");
  const again = canaryOf(store, "p", now + 320);
  const ok = completeCanary(
    store,
    { pool: "p", ticketId: again.ticketId, outcome: "ok", nowMs: now + 320, nextCooldownMs: 0 },
    ON,
  );
  assert.deepEqual(ok, { accepted: true, phase: "CLOSED", cooldownUntilMs: 0 });
  assert.deepEqual(peek(store, "p", now), {
    phase: "CLOSED",
    cooldownUntilMs: 0,
    failures: 0,
    ticket: null,
  });
});

void test("stale, wrong, duplicate and expired completions are rejected without touching state", () => {
  const store = createMemoryCircuitStore();
  const complete = (ticketId: string, nowMs: number) =>
    completeCanary(store, { pool: "p", ticketId, outcome: "ok", nowMs, nextCooldownMs: 0 }, ON);
  assert.deepEqual(complete("x", T0), { accepted: false, reason: "no-canary" });
  tripCircuit(store, "p", T0, T0);
  const first = canaryOf(store, "p", T0);
  const before = peek(store, "p", T0);
  assert.deepEqual(complete("wrong", T0 + 1), { accepted: false, reason: "stale-ticket" });
  assert.deepEqual(peek(store, "p", T0), before);
  assert.deepEqual(complete(first.ticketId, first.expiresAtMs), {
    accepted: false,
    reason: "expired-ticket",
  });
  const second = canaryOf(store, "p", first.expiresAtMs);
  assert.notEqual(second.ticketId, first.ticketId);
  assert.deepEqual(complete(first.ticketId, first.expiresAtMs + 1), {
    accepted: false,
    reason: "stale-ticket",
  });
  assert.equal(complete(second.ticketId, first.expiresAtMs + 1).accepted, true);
  assert.deepEqual(complete(second.ticketId, first.expiresAtMs + 2), {
    accepted: false,
    reason: "no-canary",
  });
  assert.equal(selectPool(store, "p", first.expiresAtMs + 2, ON).decision, "allow");
  assert.throws(() => complete("x", -1), RangeError);
});

void test("an orphaned canary is reclaimed by the next caller and the pool never wedges", () => {
  const store = createMemoryCircuitStore();
  tripCircuit(store, "p", T0, T0);
  const orphan = canaryOf(store, "p", T0);
  assert.equal(selectPool(store, "p", orphan.expiresAtMs - 1, ON).decision, "fallback");
  const claimed = selectPool(store, "p", orphan.expiresAtMs, ON);
  assert.ok(
    claimed.decision === "canary" &&
      claimed.reclaimed &&
      claimed.ticket.ticketId !== orphan.ticketId,
  );
  tripCircuit(store, "p", T0 + 5000, T0 + 9000);
  assert.deepEqual(
    selectPool(store, "p", T0 + 6000, ON),
    { decision: "fallback", reason: "cooldown-open", retryAfterMs: 3000 },
    "a fresh exhaustion drops the in-flight canary",
  );
  closeCircuit(store, "p", T0 + 7000);
  assert.equal(selectPool(store, "p", T0 + 7000, ON).decision, "allow");
});

void test("kill switch: default off, AO_CANARY=0 beats the preference, bad values fall back to defaults", () => {
  assert.equal(resolveCanaryConfig(undefined, {}).enabled, false);
  assert.equal(resolveCanaryConfig({ circuit: { canary_mode: "off" } }, {}).enabled, false);
  assert.equal(resolveCanaryConfig({ circuit: { canary_mode: "on" } }, {}).enabled, true);
  assert.equal(
    resolveCanaryConfig({ circuit: { canary_mode: "on" } }, { AO_CANARY: "0" }).enabled,
    false,
  );
  assert.equal(
    resolveCanaryConfig({ circuit: { canary_mode: "on" } }, { AO_CANARY: "1" }).enabled,
    true,
  );
  assert.equal(resolveCanaryConfig({ circuit: { canary_mode: true } }, {}).enabled, false);
  const custom = resolveCanaryConfig(
    { circuit: { canary_ticket_ttl_seconds: 30, canary_max_cooldown_minutes: 2 } },
    {},
  );
  assert.deepEqual([custom.ticketTtlMs, custom.maxCooldownMs], [30_000, 120_000]);
  const bad = resolveCanaryConfig(
    { circuit: { canary_ticket_ttl_seconds: -1, canary_max_cooldown_minutes: "x" } },
    {},
  );
  assert.deepEqual([bad.ticketTtlMs, bad.maxCooldownMs], [300_000, 86_400_000]);
});

void test("unreadable persisted circuit state fails open", (t) => {
  const root = mkdtempSync(join(tmpdir(), "circuit-canary-"));
  const state = openStateStore(join(root, "state.sqlite"));
  t.after(() => {
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  state.tx((db) =>
    db
      .prepare(
        "INSERT INTO provider_runtime_state(provider_key, state_json, updated_at_ms) VALUES (?, ?, 0)",
      )
      .run("circuit:p", '{"phase":"HALF_OPEN"'),
  );
  assert.equal(selectPool(createSqliteCircuitStore(state), "p", T0, ON).decision, "allow");
});

function persist(t: TestContext, rows: Record<string, string>): CircuitStore {
  const root = mkdtempSync(join(tmpdir(), "circuit-canary-"));
  const state = openStateStore(join(root, "state.sqlite"));
  t.after(() => {
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const [pool, json] of Object.entries(rows))
    state.tx((db) =>
      db
        .prepare(
          "INSERT INTO provider_runtime_state(provider_key, state_json, updated_at_ms) VALUES (?, ?, 0)",
        )
        .run(`circuit:${pool}`, json),
    );
  return createSqliteCircuitStore(state);
}

void test("corrupt persisted circuit rows recover to CLOSED instead of wedging or throwing", (t) => {
  const ticket = { ticketId: "t1", pool: "p", issuedAtMs: 0, expiresAtMs: T0 + 60_000 };
  const row = (patch: object) =>
    JSON.stringify({ phase: "HALF_OPEN", cooldownUntilMs: 0, failures: 0, ticket, ...patch });
  const bad: Record<string, string> = {
    "missing-ticket-id": row({ ticket: { ...ticket, ticketId: undefined } }),
    "empty-ticket-id": row({ ticket: { ...ticket, ticketId: "" } }),
    "non-numeric-expiry": row({ ticket: { ...ticket, expiresAtMs: "never" } }),
    "expiry-before-issue": row({ ticket: { ...ticket, expiresAtMs: -1 } }),
    "other-pool": row({ ticket: { ...ticket, pool: "elsewhere" } }),
    "half-open-without-ticket": row({ ticket: null }),
    "open-with-ticket": row({ phase: "OPEN" }),
    "negative-failures": row({ phase: "OPEN", ticket: null, failures: -1 }),
    "negative-cooldown": row({ phase: "OPEN", ticket: null, cooldownUntilMs: -5 }),
    "fractional-failures": row({ phase: "OPEN", ticket: null, failures: 0.5 }),
    "unknown-phase": row({ phase: "AJAR", ticket: null }),
    "not-an-object": "42",
  };
  const store = persist(
    t,
    Object.fromEntries(
      Object.entries(bad).map(([name, json]) => [
        name,
        json.replaceAll('"p"', JSON.stringify(name)),
      ]),
    ),
  );
  for (const name of Object.keys(bad)) {
    assert.equal(selectPool(store, name, T0, ON).decision, "allow", name);
    tripCircuit(store, name, T0, T0);
    const election = canaryOf(store, name, T0);
    const done = {
      pool: name,
      ticketId: election.ticketId,
      outcome: "quota",
      nowMs: T0,
      nextCooldownMs: 1000,
    } as const;
    assert.equal(completeCanary(store, done, ON).accepted, true, name);
  }
});

void test("boundary inputs are rejected before any state is mutated", (t) => {
  for (const store of [createMemoryCircuitStore(), sqliteStore(t)]) {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      assert.throws(() => tripCircuit(store, "p", bad, T0), RangeError);
      assert.throws(() => closeCircuit(store, "p", bad), RangeError);
      assert.throws(() => selectPool(store, "p", bad, ON), RangeError);
    }
    assert.throws(() => tripCircuit(store, "p", T0, Number.NaN), RangeError);
    assert.deepEqual(peek(store, "p", T0), {
      phase: "CLOSED",
      cooldownUntilMs: 0,
      failures: 0,
      ticket: null,
    });
    tripCircuit(store, "p", T0, T0);
    for (const ticketTtlMs of [0, -100, Number.NaN, Number.POSITIVE_INFINITY])
      assert.throws(() => selectPool(store, "p", T0, { ...ON, ticketTtlMs }), RangeError);
    assert.equal(
      selectPool(store, "p", T0, { ...OFF, ticketTtlMs: 0 }).decision,
      "allow",
      "off never reads the ttl",
    );
    assert.equal(peek(store, "p", T0).phase, "OPEN", "rejected selects minted nothing");
    const ticket = canaryOf(store, "p", T0);
    const before = peek(store, "p", T0);
    for (const maxCooldownMs of [-100, Number.NaN, Number.POSITIVE_INFINITY]) {
      const input = {
        pool: "p",
        ticketId: ticket.ticketId,
        outcome: "quota",
        nowMs: T0,
        nextCooldownMs: 1000,
      } as const;
      assert.throws(() => completeCanary(store, input, { maxCooldownMs }), RangeError);
      assert.deepEqual(peek(store, "p", T0), before);
    }
  }
});

type Op =
  | { op: "select"; dt: number }
  | { op: "trip"; dt: number; cool: number }
  | { op: "close"; dt: number }
  | {
      op: "complete";
      dt: number;
      which: "current" | "stale" | "bogus";
      outcome: "ok" | "quota" | "error";
      next: number;
    };

const dt = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 400 }) },
  fc.constant(0),
  fc.integer({ min: 400, max: 5000 }),
);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ op: fc.constant("select" as const), dt }) },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("trip" as const),
      dt,
      cool: fc.integer({ min: 0, max: 3000 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("close" as const), dt }) },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("complete" as const),
      dt,
      which: fc.constantFrom(
        "current" as const,
        "current" as const,
        "stale" as const,
        "bogus" as const,
      ),
      outcome: fc.constantFrom("ok" as const, "quota" as const, "error" as const),
      next: fc.integer({ min: 0, max: 2000 }),
    }),
  },
);

type Model = {
  now: number;
  closed: boolean;
  cooldown: number;
  failures: number;
  live: CanaryTicket | null;
  issued: string[];
};

function checkSelect(store: CircuitStore, pool: string, m: Model, config: CanaryConfig): string {
  const before = peek(store, pool, m.now);
  const got = selectPool(store, pool, m.now, config);
  const waiting = !m.closed && m.now < m.cooldown;
  if (m.closed || (!waiting && !config.enabled)) assert.equal(got.decision, "allow");
  else if (waiting) {
    const expected = {
      decision: "fallback",
      reason: "cooldown-open",
      retryAfterMs: m.cooldown - m.now,
    };
    assert.deepEqual(got, expected);
  } else if (m.live !== null && m.now < m.live.expiresAtMs) {
    const expected = {
      decision: "fallback",
      reason: "canary-active",
      retryAfterMs: m.live.expiresAtMs - m.now,
    };
    assert.deepEqual(got, expected);
  } else {
    assert.ok(got.decision === "canary");
    assert.ok(!m.issued.includes(got.ticket.ticketId), "ticket ids are never reused");
    assert.equal(got.reclaimed, m.live !== null);
    assert.equal(got.ticket.expiresAtMs, m.now + config.ticketTtlMs);
    m.issued.push(got.ticket.ticketId);
    m.live = got.ticket;
  }
  if (got.decision !== "canary") assert.deepEqual(peek(store, pool, m.now), before);
  return got.decision === "canary"
    ? `canary#${m.issued.length}${got.reclaimed ? "r" : ""}`
    : JSON.stringify(got);
}

function checkComplete(
  store: CircuitStore,
  pool: string,
  m: Model,
  step: Extract<Op, { op: "complete" }>,
  config: CanaryConfig,
): string {
  const before = peek(store, pool, m.now);
  const stale = m.issued.find((id) => id !== m.live?.ticketId);
  let ticketId = "bogus-id";
  if (step.which === "current" && m.live !== null) ticketId = m.live.ticketId;
  if (step.which === "stale" && stale !== undefined) ticketId = stale;
  const input = { pool, ticketId, outcome: step.outcome, nowMs: m.now, nextCooldownMs: step.next };
  const got = completeCanary(store, input, config);
  if (m.live === null) assert.deepEqual(got, { accepted: false, reason: "no-canary" });
  else if (ticketId !== m.live.ticketId)
    assert.deepEqual(got, { accepted: false, reason: "stale-ticket" });
  else if (m.now >= m.live.expiresAtMs)
    assert.deepEqual(got, { accepted: false, reason: "expired-ticket" });
  else {
    const wait = Math.min(config.maxCooldownMs, step.next * 2 ** Math.min(m.failures, 30));
    m.live = null;
    m.closed = step.outcome === "ok";
    if (m.closed) m.failures = 0;
    else {
      m.cooldown = m.now + wait;
      m.failures += step.outcome === "quota" ? 1 : 0;
    }
    const phase = m.closed ? "CLOSED" : "OPEN";
    assert.deepEqual(got, { accepted: true, phase, cooldownUntilMs: m.closed ? 0 : m.cooldown });
  }
  if (!got.accepted)
    assert.deepEqual(peek(store, pool, m.now), before, "rejected completion kept state");
  return JSON.stringify(got);
}

function replay(
  store: CircuitStore,
  pool: string,
  ops: readonly Op[],
  config: CanaryConfig,
): string[] {
  const m: Model = { now: T0, closed: true, cooldown: 0, failures: 0, live: null, issued: [] };
  const log: string[] = [];
  for (const step of ops) {
    m.now += step.dt;
    if (step.op === "trip") {
      tripCircuit(store, pool, m.now, m.now + step.cool);
      m.failures = m.closed ? 0 : m.failures;
      [m.closed, m.cooldown, m.live] = [false, m.now + step.cool, null];
      log.push(`trip ${m.cooldown}`);
    } else if (step.op === "close") {
      closeCircuit(store, pool, m.now);
      [m.closed, m.failures, m.live] = [true, 0, null];
      log.push("close");
    } else if (step.op === "select") log.push(checkSelect(store, pool, m, config));
    else log.push(checkComplete(store, pool, m, step, config));
    const state = peek(store, pool, m.now);
    assert.equal(state.phase === "CLOSED", m.closed);
    assert.equal(state.ticket !== null, state.phase === "HALF_OPEN");
  }
  return log;
}

void test("1,000 randomized sequences keep one live ticket, honour cooldowns and recover orphans", () => {
  const kinds = [
    "canary#",
    '{"decision":"fallback","reason":"cooldown-open"',
    '{"decision":"fallback","reason":"canary-active"',
    '{"accepted":true,"phase":"CLOSED"',
    '{"accepted":true,"phase":"OPEN"',
    '{"accepted":false,"reason":"stale-ticket"',
    '{"accepted":false,"reason":"expired-ticket"',
    '{"accepted":false,"reason":"no-canary"',
  ];
  const seen = new Map<string, number>();
  fc.assert(
    fc.property(fc.array(opArb, { minLength: 10, maxLength: 80 }), fc.uuid(), (ops, pool) => {
      for (const line of replay(createMemoryCircuitStore(), pool, ops, ON)) {
        const kind =
          line.startsWith("canary#") && line.endsWith("r")
            ? "reclaim"
            : kinds.find((k) => line.startsWith(k));
        seen.set(kind ?? "", (seen.get(kind ?? "") ?? 0) + 1);
      }
    }),
    { numRuns: 1000 },
  );
  for (const kind of [...kinds, "reclaim"])
    assert.ok((seen.get(kind) ?? 0) > 0, `never exercised ${kind}`);
});

void test("with canary mode off (or AO_CANARY=0) sequences keep plain cooldown behaviour and never mint tickets", () => {
  const config = resolveCanaryConfig({ circuit: { canary_mode: "on" } }, { AO_CANARY: "0" });
  assert.deepEqual(config, { ...OFF, ticketTtlMs: 300_000, maxCooldownMs: 86_400_000 });
  fc.assert(
    fc.property(fc.array(opArb, { minLength: 10, maxLength: 80 }), (ops) => {
      const store = createMemoryCircuitStore();
      for (const line of replay(store, "p", ops, config)) assert.ok(!line.startsWith("canary"));
    }),
    { numRuns: 1000 },
  );
});

void test("the SQLite store behaves exactly like the in-memory store across random sequences", (t) => {
  const sqlite = sqliteStore(t);
  let run = 0;
  fc.assert(
    fc.property(fc.array(opArb, { minLength: 10, maxLength: 60 }), fc.boolean(), (ops, enabled) => {
      const config = { ...ON, enabled };
      const memory = replay(createMemoryCircuitStore(), "p", ops, config);
      assert.deepEqual(replay(sqlite, `pool-${run++}`, ops, config), memory);
    }),
    { numRuns: 150 },
  );
});
