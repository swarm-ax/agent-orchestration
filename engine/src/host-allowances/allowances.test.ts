import assert from "node:assert/strict";
import { test } from "node:test";

import { canRelease, evictedAtBoundary, reportHistory, membershipAtBoundary } from "./entry.ts";
import { allowance, report, seen, stamp } from "./fixtures.ts";

void test("tr=13505: the first published ack pins a sole established host until the newcomer replies", () => {
  const newcomer = report("N0", 1, { established: false });
  const first = report("E0", 2, { seen: seen(newcomer) });
  const burst = report("E0", 3, { demand: 1000, seen: seen(newcomer) });
  const owner = allowance("E0", [newcomer, first, burst]);
  const promoted = allowance("N0", [newcomer, first], { established: false });
  assert.equal(owner.remaining, 425);
  assert.deepEqual(promoted, { remaining: 425, reserve: 150, established: true });
  const reply = report("N0", 4, { seen: seen(burst) });
  assert.equal(allowance("E0", [first, burst, reply]).remaining, 850 * (1000 / 1050));
});

void test("tr=475: a release preserves sunk usage and does not bypass newcomer ack gating", () => {
  const release = report("E0", 1, { used: 100, released: true });
  const newcomer = report("N0", 2, { established: false });
  const first = report("E1", 3, { used: 334.3, seen: seen(release, newcomer) });
  const spike = report("E1", 4, { used: 334.3, demand: 1000, seen: first.seen });
  const externalSpend = 236.4;
  const local = allowance("E1", [release, newcomer, first, spike], { used: 334.3, externalSpend });
  const promoted = allowance("N0", [release, newcomer, first], {
    established: false,
    externalSpend,
  });
  assert.equal(promoted.established, true);
  assert.equal(local.remaining.toFixed(2), "89.65");
  assert.equal(promoted.remaining.toFixed(2), "89.65");
});

void test("tr=8266: repeated release and rejoin cannot reset bootstrap spend", () => {
  const options = { maxHosts: 20 };
  const newcomer = report("N6", 1, { established: false });
  const first = allowance("N6", [newcomer], { established: false, options });
  assert.equal(first.remaining, 3.75);
  let reports = [newcomer];
  for (let cycle = 0; cycle < 8; cycle++) {
    const spent = first.remaining;
    const release = report("N6", 2 * cycle + 2, {
      established: false,
      used: spent,
      released: true,
    });
    assert.equal(allowance("N6", [...reports, release], { established: false }).remaining, 0);
    const rejoin = report("N6", 2 * cycle + 3, { established: false, used: spent });
    reports = [...reports, release, rejoin];
    const result = allowance("N6", reports, {
      established: false,
      joinedAt: release.stamp,
      unestablishedUsed: spent,
      options,
    });
    assert.equal(result.remaining, 0);
    assert.equal(result.established, false);
  }
});

void test("Case (c) trace A: two survivors stay established and can evict one sleeper at the boundary", () => {
  const frozen = new Set(["H0", "H1", "H2"]);
  const a = report("H0", 1);
  const b = report("H1", 1);
  const aAck = report("H0", 2, { seen: seen(b) });
  const bAck = report("H1", 2, { seen: seen(a) });
  const previous = reportHistory([a, b, aAck, bAck]);
  const afterA = membershipAtBoundary("H0", frozen, previous);
  const afterB = membershipAtBoundary("H1", frozen, previous);
  assert.deepEqual(afterA, { established: true, silentInPreviousWindow: ["H2"] });
  assert.deepEqual(afterB, afterA);
  assert.deepEqual(membershipAtBoundary("H2", frozen, previous), {
    established: false,
    silentInPreviousWindow: [],
  });
  const silent = afterA.silentInPreviousWindow;
  const nextA = report("H0", 3, { silentInPreviousWindow: silent });
  const nextB = report("H1", 3, { silentInPreviousWindow: silent });
  assert.deepEqual([...evictedAtBoundary(frozen, reportHistory([nextA]))], []);
  const current = [
    nextA,
    nextB,
    report("H0", 4, { seen: seen(nextB) }),
    report("H1", 4, { seen: seen(nextA) }),
  ];
  const evicted = evictedAtBoundary(frozen, reportHistory(current));
  assert.deepEqual([...evicted], ["H2"]);
  const spend = ["H0", "H1"].map((self) => allowance(self, current, { frozen, evicted }).remaining);
  assert.deepEqual(spend, [425, 425]);
});

void test("Case (c) trace B: a two-host partition never lets either host evict the other", () => {
  const frozen = new Set(["H0", "H1"]);
  assert.deepEqual(membershipAtBoundary("H0", frozen, reportHistory([])), {
    established: true,
    silentInPreviousWindow: [],
  });
  for (const self of frozen) {
    const peer = self === "H0" ? "H1" : "H0";
    const local = report(self, 3, { silentInPreviousWindow: [peer] });
    const evicted = evictedAtBoundary(frozen, reportHistory([local]));
    assert.equal(evicted.size, 0);
    assert.deepEqual(allowance(self, [local], { frozen, evicted }), {
      established: true,
      remaining: 0,
      reserve: 150,
    });
  }
});

void test("a newcomer island cannot promote and a missing transitive peer holds an established host", () => {
  const c = report("C", 1, { established: false });
  const b = report("B", 2, { seen: seen(c) });
  const a = report("A", 3, { established: false, seen: seen(b) });
  const bAck = report("B", 4, { seen: seen(a, c) });
  assert.equal(allowance("A", [a, bAck], { established: false }).established, false);
  assert.equal(allowance("A", [a, bAck]).remaining, 0);
  assert.equal(
    allowance("A", [a, { ...bAck, established: false }, c], { established: false }).established,
    false,
  );
});

void test("pre-release acknowledgements cannot re-establish a rejoining host", () => {
  const before = report("A", 1, { established: false });
  const peer = report("B", 2, { seen: seen(before) });
  const release = report("A", 3, { released: true });
  const rejoin = report("A", 4, { established: false });
  const options = { established: false, joinedAt: stamp("A", 3) };
  assert.equal(allowance("A", [before, peer, release, rejoin], options).established, false);
  const ack = report("B", 5, { seen: seen(rejoin) });
  assert.equal(allowance("A", [before, peer, release, rejoin, ack], options).established, true);
  assert.equal(canRelease(true, [undefined, release, before]), false);
  assert.equal(canRelease(true, [peer]), true);
  assert.equal(canRelease(false, []), true);
});

void test("blind newcomers cannot collectively draw more than half the reserve", () => {
  const remaining = Array.from({ length: 20 }, (_, index) => {
    const host = `N${index}`;
    const result = allowance(host, [report(host, 1)], { established: false, pulled: false });
    assert.equal(result.established, false);
    return result.remaining;
  });
  assert.equal(
    remaining.reduce((a, b) => a + b, 0),
    75,
  );
});

void test("reserve floor, measured reserve, caps, and single-host defaults are independent inputs", () => {
  const reports = [report("A", 1)];
  assert.equal(allowance("A", reports, { multiHost: false, used: 200 }).remaining, 800);
  assert.equal(
    allowance("A", reports, { burnDuringSyncLag: 250, syncLagSampleCount: 19 }).reserve,
    150,
  );
  assert.equal(
    allowance("A", reports, { burnDuringSyncLag: 250, syncLagSampleCount: 20 }).reserve,
    250,
  );
  const options = { reserveFloor: 0.25, caps: new Map([["A", 0.5]]) };
  assert.equal(allowance("A", reports, { options }).remaining, 375);
});

void test("a waking established host holds when its pull has not completed", () => {
  const result = allowance("A", [report("A", 1)], { pulled: false, frozen: new Set(["B"]) });
  assert.deepEqual(result, { established: true, remaining: 0, reserve: 150 });
});

void test("a floor gives a ready host a positive share even when a competing host bursts", () => {
  const a = report("A", 1, { demand: 0 });
  const b = report("B", 2, { demand: 900, seen: seen(a) });
  const options = { floors: new Map([["A", 100]]) };
  assert.equal(allowance("A", [a, b], { options }).remaining, 85);
  assert.equal(
    allowance("A", [a, b], { options: { ...options, caps: new Map([["B", 0.5]]) } }).remaining,
    425,
  );
});
