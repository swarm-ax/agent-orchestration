import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import type { Hlc } from "../shards/hlc.ts";
import {
  allocateAllowance,
  canRelease,
  evictedAtBoundary,
  membershipAtBoundary,
  reportHistory,
  type AllowanceReport,
} from "./entry.ts";
import { waterFill } from "./water-fill.ts";

const stamp = (host: string, wall: number): Hlc => ({ wall, node: host, counter: 0 });

function report(
  host: string,
  tick: number,
  fields: Partial<Omit<AllowanceReport, "host" | "stamp">> = {},
): AllowanceReport {
  return {
    host,
    stamp: stamp(host, tick),
    used: 0,
    weight: 1,
    claims: 0,
    demand: 50,
    established: true,
    released: false,
    seen: new Map(),
    ...fields,
  };
}

const seen = (...reports: AllowanceReport[]): ReadonlyMap<string, Hlc> =>
  new Map(reports.map((item) => [item.host, item.stamp]));

function allowance(
  self: string,
  reports: readonly AllowanceReport[],
  fields: Partial<Parameters<typeof allocateAllowance>[0]> = {},
): ReturnType<typeof allocateAllowance> {
  return allocateAllowance({
    self,
    reports,
    ceiling: 1000,
    used: 0,
    unestablishedUsed: 0,
    multiHost: true,
    established: true,
    pulled: true,
    joinedAt: stamp(self, 0),
    frozen: new Set(),
    ...fields,
  });
}

void test("tr=13505: the first published ack pins a sole established host until the newcomer replies", () => {
  const newcomer = report("N0", 1, { established: false });
  const first = report("E0", 2, { seen: seen(newcomer) });
  const burst = report("E0", 3, { demand: 1000, seen: seen(newcomer) });
  const promoted = allowance("N0", [newcomer, first], { established: false });
  const owner = allowance("E0", [newcomer, first, burst]);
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
  let spent = 0;
  for (let cycle = 0; cycle < 8; cycle++) {
    spent += allowance("N6", reports, {
      established: false,
      unestablishedUsed: spent,
      options,
    }).remaining;
    assert.equal(spent, first.remaining);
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
    const previous = reportHistory([report(self, 1), report(self, 2)]);
    const boundary = membershipAtBoundary(self, frozen, previous);
    const local = report(self, 3, boundary);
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
  const mutual = report("A", 5, { established: false, seen: seen(bAck, c) });
  const newcomerPeers = [
    a,
    c,
    mutual,
    { ...bAck, established: false },
    report("C", 6, { established: false, seen: seen(mutual) }),
  ];
  assert.deepEqual(allowance("A", newcomerPeers, { established: false }), {
    remaining: 3.75,
    reserve: 150,
    established: false,
  });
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

const randomKnob = fc.integer({ min: 0, max: 65535 });
const TOLERANCE = 1e-8;

type Host = {
  id: string;
  established: boolean;
  used: number;
  bootstrap: number;
  joinedAt: number;
  releasedUntil: number;
  view: AllowanceReport[];
  published: AllowanceReport[];
};

function fleet(established: number, newcomers: number): Host[] {
  const initial = Array.from({ length: established }, (_, index) => report(`H${index}`, 1));
  const acks = initial.map(({ host }) => report(host, 2, { seen: seen(...initial) }));
  const hosts = [
    ...initial,
    ...Array.from({ length: newcomers }, (_, index) => report(`N${index}`, 1)),
  ];
  return hosts.map(({ host }, index) => {
    const old = index < established;
    const published = [...initial, ...acks].filter((item) => item.host === host);
    return {
      id: host,
      established: old,
      used: 0,
      bootstrap: 0,
      joinedAt: 0,
      releasedUntil: 0,
      view: old ? [...initial, ...acks] : [],
      published: old ? published : [],
    };
  });
}

type Trial = {
  established: number;
  newcomers: number;
  lag: number;
  drops: number;
  partition: number;
  knobs: number[];
  external: number;
  cap: number;
};

function knob(trial: Trial, index: number): number {
  return trial.knobs[index % trial.knobs.length] ?? 0;
}

function delivery(trial: Trial, from: number, to: number, tick: number): number {
  const noise = knob(trial, tick * 29 + from * 13 + to * 7);
  const crosses = from < trial.partition && to >= trial.partition;
  const returns = to < trial.partition && from >= trial.partition;
  if (
    (tick >= 7 && tick <= 15 && (crosses || (trial.drops > 25 && returns))) ||
    noise % 100 < trial.drops
  ) {
    return 0;
  }
  return tick - 1 - (noise % (trial.lag + 1));
}

function receive(host: Host, hosts: Host[], trial: Trial, index: number, tick: number): void {
  for (const [from, peer] of hosts.entries()) {
    if (from === index) continue;
    const cutoff = delivery(trial, from, index, tick);
    for (const item of peer.published) {
      if (item.stamp.wall <= cutoff && !host.view.includes(item)) host.view.push(item);
    }
  }
}

function publish(host: Host, trial: Trial, index: number, tick: number, released = false): void {
  const knobs = knob(trial, tick * 11 + index * 17);
  const observations = host.view.toSorted((a, b) => a.stamp.wall - b.stamp.wall);
  const item = report(host.id, tick, {
    established: host.established,
    released,
    used: host.used,
    demand: knobs % 3 === 0 ? 0 : knobs % 1000,
    claims: knobs % 16,
    weight: 1 + (index % 3),
    seen: seen(...observations.filter((other) => other.host !== host.id)),
  });
  host.published.push(item);
  host.view.push(item);
}

function suspend(host: Host, trial: Trial, index: number, tick: number): boolean {
  if (tick < host.releasedUntil) return true;
  if (tick === host.releasedUntil) host.joinedAt = tick - 1;
  if (trial.newcomers === 0 || index !== trial.established || tick % 5 !== 1) return false;
  const latest = [...reportHistory(host.view).values()]
    .map((history) => history.at(-1))
    .filter((item) => item?.host !== host.id);
  if (!canRelease(host.established, latest)) return false;
  publish(host, trial, index, tick, true);
  host.releasedUntil = tick + 2;
  host.established = false;
  return true;
}

function boundedTrial(trial: Trial): void {
  const hosts = fleet(trial.established, trial.newcomers);
  const frozen = new Set(hosts.slice(0, trial.established).map(({ id }) => id));
  const floors = new Map(hosts.map(({ id }, index) => [id, index % 15]));
  const caps = new Map(hosts.map(({ id }) => [id, trial.cap / 100]));
  const options = { floors, caps };
  for (let tick = 3; tick <= 19; tick++) {
    for (const [index, host] of hosts.entries()) {
      if (!host.established && tick < 3 + (index % 5)) continue;
      if (index === 0 && tick >= 7 && tick <= 15 && trial.partition % 2 === 0) continue;
      receive(host, hosts, trial, index, tick);
      if (suspend(host, trial, index, tick)) continue;
      publish(host, trial, index, tick);
      const fields = {
        frozen,
        options,
        externalSpend: trial.external,
        used: host.used,
        unestablishedUsed: host.bootstrap,
        established: host.established,
        joinedAt: stamp(host.id, host.joinedAt),
      };
      const slice = allowance(host.id, host.view, fields);
      if (tick === 13) assert.deepEqual(slice, allowance(host.id, host.view.toReversed(), fields));
      host.established = slice.established;
      const fraction = (knob(trial, tick + index) % 11) / 10;
      const spent = slice.remaining * fraction;
      host.used += spent;
      if (!host.established) host.bootstrap += spent;
    }
    const accounted = hosts.reduce((sum, host) => sum + host.used, trial.external);
    const growth = 75 * ((tick - 3) / 16);
    assert.ok(accounted + growth <= 1000 + TOLERANCE, `tick ${tick}: ${accounted + growth}`);
  }
}

void test("2,000 divergent fleet views under lag, partitions, sleep, rejoin and newcomer promotion", () => {
  fc.assert(
    fc.property(
      fc.record({
        established: fc.integer({ min: 1, max: 6 }),
        newcomers: fc.integer({ min: 0, max: 10 }),
        lag: fc.integer({ min: 0, max: 8 }),
        drops: fc.integer({ min: 0, max: 60 }),
        partition: fc.integer({ min: 0, max: 6 }),
        external: fc.integer({ min: 0, max: 500 }),
        cap: fc.integer({ min: 10, max: 100 }),
        knobs: fc.array(randomKnob, { minLength: 32, maxLength: 32 }),
      }),
      boundedTrial,
    ),
    { seed: 628, numRuns: 2000 },
  );
});

void test("water filling is bounded, monotone in peer pressure, and redistributes capped shares", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          weight: fc.integer({ min: 0, max: 100 }),
          limit: fc.integer({ min: 0, max: 1000 }),
        }),
        { minLength: 2, maxLength: 20 },
      ),
      (shares) => {
        const result = waterFill(850, shares);
        const [local, peer, ...others] = shares;
        assert.ok(local !== undefined && peer !== undefined);
        const moreDemand = waterFill(850, [
          local,
          { ...peer, weight: peer.weight + 50 },
          ...others,
        ]);
        const moreSunk = waterFill(800, [
          local,
          { ...peer, limit: Math.max(0, peer.limit - 50) },
          ...others,
        ]);
        const sum = result.reduce((a, b) => a + b, 0);
        assert.ok(
          result.every((units, index) => units >= 0 && units <= (shares[index]?.limit ?? 0)),
        );
        assert.ok((moreDemand[0] ?? 0) <= (result[0] ?? 0) + TOLERANCE);
        assert.ok((moreSunk[0] ?? 0) <= (result[0] ?? 0) + TOLERANCE);
        assert.ok(
          Math.abs(
            sum -
              Math.min(
                850,
                shares.reduce((a, b) => a + b.limit, 0),
              ),
          ) < TOLERANCE,
        );
      },
    ),
    { seed: 629, numRuns: 500 },
  );
});

void test("demand drop and respike stay pinned until every gating peer acknowledges the respike", () => {
  const a = report("A", 1);
  const b = report("B", 2, { seen: seen(a) });
  const drop = report("A", 3, { demand: 0, seen: seen(b) });
  const respike = report("A", 4, { demand: 50, seen: seen(b) });
  for (const own of [[drop], [drop, respike]]) {
    assert.ok(allowance("A", [a, b, ...own]).remaining < 0.001);
  }
  const newAck = report("B", 5, { seen: seen(respike) });
  assert.equal(
    allowance("A", [a, b, drop, respike, newAck], { joinedAt: stamp("A", 0) }).remaining,
    425,
  );
});

function boundaryTrial(size: number, sleeperIndex: number, rounds: number): void {
  const ids = Array.from({ length: size }, (_, index) => `H${index}`);
  let frozen = new Set(ids);
  let previous = reportHistory([]);
  for (let window = 1; window <= rounds; window++) {
    const base = 4 * window;
    const awake = ids.filter((id) => id !== ids[sleeperIndex % size]);
    const first = awake.map((id) => {
      const state = membershipAtBoundary(id, frozen, previous);
      return report(id, base, {
        established: window === 1 || state.established,
        silentInPreviousWindow: state.silentInPreviousWindow,
      });
    });
    const next = awake.map((id) => report(id, base + 1, { seen: seen(...first) }));
    previous = reportHistory([...first, ...next]);
    if (window === 1) continue;
    const duringStart = evictedAtBoundary(frozen, reportHistory(first));
    for (const self of awake) {
      assert.equal(allowance(self, first, { frozen, evicted: duringStart }).remaining, 0);
    }
    const evicted = evictedAtBoundary(frozen, previous);
    assert.ok(first.every((item) => item.established));
    const total = awake.reduce(
      (sum, self) => sum + allowance(self, [...first, ...next], { frozen, evicted }).remaining,
      0,
    );
    assert.ok(Math.abs(total - 850) < TOLERANCE);
    frozen = new Set(awake);
  }
}

void test("a connected majority recovers the envelope across successive windows with one sleeper", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 3, max: 20 }),
      fc.integer({ min: 0, max: 19 }),
      fc.integer({ min: 2, max: 4 }),
      boundaryTrial,
    ),
    { seed: 630, numRuns: 200 },
  );
});

function replayTick(hosts: Host[], index: number, tick: number, frozen: ReadonlySet<string>): void {
  const host = hosts[index];
  assert.ok(host !== undefined);
  const blackout =
    (index === 0 && tick >= 8 && tick <= 20) || (index === 1 && tick >= 23 && tick <= 37);
  if (blackout) return;
  for (const [from, peer] of hosts.entries()) {
    if (from === index) continue;
    const lag = 1 + ((from + index) % 4);
    for (const item of peer.published) {
      if (item.stamp.wall <= tick - lag && !host.view.includes(item)) host.view.push(item);
    }
  }
  const recent = [...reportHistory(host.view).values()]
    .map((history) => history.at(-1))
    .filter((item) => item !== undefined)
    .filter((item) => item.host !== host.id);
  const published = report(host.id, tick, { used: host.used, seen: seen(...recent) });
  host.published.push(published);
  host.view.push(published);
  for (let dispatch = 0; dispatch < 10; dispatch++) {
    const slice = allowance(host.id, host.view, { frozen, used: host.used });
    if (slice.remaining >= 1) host.used += 1;
  }
}

void test("eight hosts sustain 500 dispatch opportunities each with 30–120 second lag and two blackouts", () => {
  const hosts = fleet(8, 0);
  const frozen = new Set(hosts.map(({ id }) => id));
  for (let tick = 3; tick < 53; tick++) {
    for (const index of hosts.keys()) replayTick(hosts, index, tick, frozen);
    assert.ok(hosts.reduce((sum, host) => sum + host.used, 0) <= 850);
  }
  assert.ok(hosts.reduce((sum, host) => sum + host.used, 0) >= 850 * 0.85);
});

void test("at the window start, established peers without acknowledgements grant no allowance", () => {
  const first = [report("A", 1), report("B", 1)];
  const frozen = new Set(["A", "B"]);
  assert.deepEqual(
    [...frozen].map((id) => allowance(id, first, { frozen }).remaining),
    [0, 0],
  );
});

void test("a retired host keeps its reported spend sunk in the current window", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 850 }), (spent) => {
      const current = [report("A", 1), report("B", 1, { used: spent })];
      const retired = new Set(["B"]);
      assert.equal(allowance("A", current, { retired }).remaining, 850 - spent);
    }),
    { seed: 631, numRuns: 100 },
  );
});

void test("two equal halves of an established fleet cannot evict each other", () => {
  const frozen = new Set(["A", "B", "C", "D"]);
  for (const side of [
    ["A", "B"],
    ["C", "D"],
  ]) {
    const missing = [...frozen].filter((id) => !side.includes(id));
    const first = side.map((id) => report(id, 3, { silentInPreviousWindow: missing }));
    const current = [...first, ...side.map((id) => report(id, 4, { seen: seen(...first) }))];
    const evicted = evictedAtBoundary(frozen, reportHistory(current));
    assert.equal(evicted.size, 0);
    assert.deepEqual(
      side.map((id) => allowance(id, current, { frozen, evicted }).remaining),
      [0, 0],
    );
  }
});
