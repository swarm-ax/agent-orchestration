import assert from "node:assert/strict";
import test from "node:test";

import { heldGroups } from "./dispatch-decide.ts";

const DAY = 86_400_000;
const MINUTE = 60_000;
const START = Date.parse("2026-12-01T00:00:00+00:00");
const WINDOWS = [0, 15, 60, 240, 1440] as const;
const DELTAS = [1, 3, 5, 15, 30, 55, 180, 480] as const;
const BACKS = [0, 0, 0, 12, 26] as const;
const SEVERITIES = ["P0", "P1", "P2", "P3", "P3"] as const;

type Row = Record<string, unknown> & { event: string; ref: string; ts: string; severity: string };

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function recordHold(retained: Row[], hold: Row, now: number, minutes: number): void {
  const prior = retained.findLast(
    (row) =>
      row.ref === hold.ref &&
      (row.event === "dispatch" ||
        row.event === "dispatch-exempt" ||
        row.event === "dispatch-hold"),
  );
  if (prior?.event === "dispatch-hold" && prior.severity === hold.severity) {
    const stamp = Date.parse(prior.ts);
    const priorMinutes =
      typeof prior.hold_dedupe_minutes === "number" ? prior.hold_dedupe_minutes : 0;
    const window = Math.min(priorMinutes, minutes) * MINUTE;
    if (prior.ts === hold.ts || (stamp <= now && now - stamp < window)) return;
  }
  retained.push({ ...hold, hold_dedupe_minutes: minutes });
}

function baseLatest(events: readonly Row[], now: number): Map<string, Row> {
  const latest = new Map<string, Row>();
  for (const row of events) {
    const stamp = Date.parse(row.ts);
    if (stamp > now - DAY && stamp <= now) latest.set(row.ref, row);
  }
  return latest;
}

function dispatchEvent(
  events: readonly Row[],
  now: number,
  ref: string,
  cap: number,
  exempt: boolean,
): string {
  if (exempt) return "dispatch-exempt";
  const counted = new Set<string>();
  for (const row of events) {
    const stamp = Date.parse(row.ts);
    if (row.event === "dispatch" && stamp > now - DAY && stamp <= now) counted.add(row.ref);
  }
  return counted.has(ref) || counted.size < cap ? "dispatch" : "dispatch-hold";
}

void test("randomized held lists include base across the rolling window", () => {
  const rng = makeRng(324);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
  const closed = new Set(["#11"]);
  let suppressed = 0;
  let crossed = 0;

  for (let sequence = 0; sequence < 1800; sequence++) {
    let count = 0;
    const base: Row[] = [];
    const retained: Row[] = [];
    let now = START;
    const cap = 1 + Math.floor(rng() * 4);
    for (let step = 0; step < 70; step++) {
      now += pick(DELTAS) * MINUTE;
      const back = sequence % 4 === 0 ? pick(BACKS) * 3_600_000 : 0;
      const ref = `#${1 + Math.floor(rng() * 11)}`;
      const severity = pick(SEVERITIES);
      const event = dispatchEvent(base, now, ref, cap, Math.floor(rng() * 9) === 0);
      const ts = new Date(event === "dispatch-hold" ? now : now - back).toISOString();
      const row: Row = { event, repo: "example", ref, ts, severity };
      base.push(row);
      if (event !== "dispatch-hold") {
        retained.push(row);
        continue;
      }
      recordHold(retained, row, now, pick(WINDOWS));
      const recent = new Map<string, { ms: number; ts: unknown }>();
      for (const e of base) {
        const stamp = Date.parse(e.ts);
        if (e.event === "dispatch" && stamp > now - DAY && stamp <= now)
          recent.set(`ref\0${e.ref}`, { ms: stamp, ts: e.ts });
      }
      const expected = new Map<string, string>();
      for (const [key, item] of baseLatest(base, now)) {
        if (item.event === "dispatch-hold" && !recent.has(`ref\0${key}`) && !closed.has(key))
          expected.set(key, item.severity);
      }
      if (expected.size > 1) {
        const shown = heldGroups(retained, recent, now, closed, true);
        const entries = new Map(
          shown
            .split(", ")
            .filter(Boolean)
            .map((term) => term.slice(0, -1).split(" (") as [string, string]),
        );
        for (const [key, sev] of expected) {
          assert.ok(entries.has(key), `seq=${sequence} now=${now} missing ${key} in ${shown}`);
          if (sequence % 4 !== 0)
            assert.equal(entries.get(key), sev, `seq=${sequence} now=${now} shown=${shown}`);
        }
        if (now - START > DAY) count += 1;
      }
    }
    if (count > 0) crossed += 1;
    suppressed += base.length - retained.length;
  }
  assert.ok(crossed >= 1500, `crossed=${crossed}`);
  assert.ok(suppressed >= 1500, `suppressed=${suppressed}`);
});

void test("heldGroups orders by severity then ref, excludes closed refs, and caps at 10", () => {
  const ts = new Date(START).toISOString();
  const rows: Row[] = [
    { event: "dispatch-hold", ref: "r-z", ts, severity: "P2" },
    { event: "dispatch-hold", ref: "r-a", ts, severity: "P3" },
    { event: "dispatch-hold", ref: "r-c", ts, severity: "P1" },
    { event: "dispatch-hold", ref: "r-closed", ts, severity: "P0" },
    ...Array.from({ length: 9 }, (_, i) => ({
      event: "dispatch-hold",
      ref: `r-${i}`,
      ts,
      severity: i % 2 === 0 ? "P2" : "P3",
    })),
  ];
  const empty = new Map<string, { ms: number; ts: unknown }>();
  const closed = new Set(["r-closed"]);
  const capped = heldGroups(rows, empty, START, closed, false);
  assert.equal(
    capped,
    "r-c (P1), r-0 (P2), r-2 (P2), r-4 (P2), r-6 (P2), r-8 (P2), r-z (P2), r-1 (P3), r-3 (P3), r-5 (P3), … 2 more (rerun with --full)",
  );
  const full = heldGroups(rows, empty, START, closed, true);
  assert.equal(
    full,
    "r-c (P1), r-0 (P2), r-2 (P2), r-4 (P2), r-6 (P2), r-8 (P2), r-z (P2), r-1 (P3), r-3 (P3), r-5 (P3), r-7 (P3), r-a (P3)",
  );
});
