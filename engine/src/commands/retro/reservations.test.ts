import assert from "node:assert/strict";
import { test } from "node:test";

import {
  illegalTransition,
  isIllegalTransition,
  transition,
  updated,
  type ReservationEvent,
  type ReservationState,
} from "./reservations.ts";

const NOW = "2026-11-20T21:00:00Z";

// Mirrors `tests/test_retro_reservations.py::MATRIX` (all 20 `(state, event)` cells).
const MATRIX: readonly (readonly [ReservationState, ReservationEvent, ReservationState | null])[] =
  [
    ["unreserved", "reserve", "reserved"],
    ["unreserved", "confirm", null],
    ["unreserved", "release", null],
    ["unreserved", "expire", null],
    ["reserved", "reserve", "reserved"],
    ["reserved", "confirm", "confirmed"],
    ["reserved", "release", "released"],
    ["reserved", "expire", "expired"],
    ["confirmed", "reserve", "confirmed"],
    ["confirmed", "confirm", "confirmed"],
    ["confirmed", "release", "released"],
    ["confirmed", "expire", null],
    ["released", "reserve", null],
    ["released", "confirm", null],
    ["released", "release", "released"],
    ["released", "expire", null],
    ["expired", "reserve", null],
    ["expired", "confirm", null],
    ["expired", "release", null],
    ["expired", "expire", "expired"],
  ];

void test("full reservation transition matrix matches Python (all 20 cells)", () => {
  for (const [state, event, expected] of MATRIX) {
    const row = { reservation_state: state, ts: NOW, idempotency_key: "drop-me" };
    const result = updated(row, event, NOW);
    assert.deepEqual(row, { reservation_state: state, ts: NOW, idempotency_key: "drop-me" });
    if (expected === null) {
      assert.deepEqual(result, illegalTransition(state, event));
      assert.deepEqual(transition(state, event), illegalTransition(state, event));
    } else {
      assert.ok(!isIllegalTransition(result));
      assert.equal(result.reservation_state, expected);
      assert.equal(Object.hasOwn(result, "idempotency_key"), false);
      assert.equal(transition(state, event), expected);
    }
  }
});
