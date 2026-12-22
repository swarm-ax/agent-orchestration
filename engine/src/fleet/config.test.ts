import assert from "node:assert/strict";
import test from "node:test";

import { fleetDefaults, observerShaper, resolveFleetConfig } from "./config.ts";

const oldBudget = { capacity: 16, maxRate: 16 };

// Drain 100 cold repos at P2 on a fake clock, ticking every 100 ms; returns elapsed ms.
function coldBoardMs(budget: { capacity: number; maxRate: number }): number {
  let now = 0;
  const shaper = observerShaper(budget, () => now);
  for (let i = 0; i < 100; i++)
    assert.ok(shaper.enqueue({ repo: `r${i}`, priority: "P2", cost: 1, value: () => undefined }));
  let drained = 0;
  while (drained < 100) {
    drained += shaper.drain().length;
    if (drained < 100) now += 100;
    assert.ok(now < 60_000, "board never finished");
  }
  return now;
}

void test("default observer budget finishes 100 cold repos within 5 s", () => {
  assert.ok(coldBoardMs(fleetDefaults.observer) <= 5_000);
});

void test("the previous 16/16 observer budget cannot finish 100 cold repos within 5 s", () => {
  assert.ok(coldBoardMs(oldBudget) > 5_000);
});

void test("capacity or rate overrides meet the same bound", () => {
  assert.ok(coldBoardMs({ capacity: 134, maxRate: 16 }) <= 5_000);
  assert.ok(coldBoardMs({ capacity: 16, maxRate: 25 }) <= 5_000);
  assert.ok(coldBoardMs({ capacity: 133, maxRate: 16 }) > 0);
});

void test("empty environment keeps the documented defaults", () => {
  assert.deepEqual(resolveFleetConfig({}), fleetDefaults);
  assert.equal(fleetDefaults.digest.dailyCap, 5);
  assert.deepEqual(resolveFleetConfig({ AO_FLEET_DIGEST: "" }), fleetDefaults);
});

void test("environment overrides each setting", () => {
  const config = resolveFleetConfig({
    AO_FLEET_OWNER_DIGEST_DAILY_CAP: "9",
    AO_FLEET_OBSERVER_CAPACITY: "200",
    AO_FLEET_OBSERVER_MAX_RATE: "30",
    AO_FLEET_OBSERVER_CONCURRENCY: "4",
    AO_FLEET_RECONCILE_TIMEOUT_MS: "2500",
    AO_FLEET_FORGE_TIMEOUT_MS: "5000",
    AO_FLEET_CAPACITY_PER_REPO: "7",
    AO_FLEET_CAPACITY_LEASE_MS: "5000",
    AO_FLEET_CAPACITY_WAIT_MS: "3000",
  });
  assert.equal(config.digest.dailyCap, 9);
  assert.deepEqual(config.observer, {
    enabled: true,
    capacity: 200,
    maxRate: 30,
    concurrency: 4,
    timeoutMs: 2500,
    forgeTimeoutMs: 5000,
  });
  assert.deepEqual(config.capacity, { enabled: true, perRepo: 7, leaseMs: 5000, waitMs: 3000 });
});

void test("documented defaults for reconcile and capacity", () => {
  assert.deepEqual(
    [fleetDefaults.observer.concurrency, fleetDefaults.observer.timeoutMs],
    [16, 4_000],
  );
  assert.equal(fleetDefaults.observer.forgeTimeoutMs, 20_000);
  assert.deepEqual(fleetDefaults.capacity, {
    enabled: true,
    perRepo: 4,
    leaseMs: 600_000,
    waitMs: 60_000,
  });
});

void test("kill switches are independent", () => {
  const observerOff = resolveFleetConfig({ AO_FLEET_OBSERVER: "off" });
  assert.deepEqual([observerOff.observer.enabled, observerOff.digest.enabled], [false, true]);
  const digestOff = resolveFleetConfig({ AO_FLEET_DIGEST: "off" });
  assert.deepEqual([digestOff.observer.enabled, digestOff.digest.enabled], [true, false]);
  assert.equal(resolveFleetConfig({ AO_FLEET_DIGEST: "on" }, digestOff).digest.enabled, true);
  const capacityOff = resolveFleetConfig({ AO_FLEET_CAPACITY: "off" });
  assert.deepEqual(
    [capacityOff.observer.enabled, capacityOff.digest.enabled, capacityOff.capacity.enabled],
    [true, true, false],
  );
  assert.equal(observerOff.capacity.enabled, true);
});

void test("invalid values name the variable and the action", () => {
  for (const [name, value] of [
    ["AO_FLEET_OBSERVER", "maybe"],
    ["AO_FLEET_DIGEST", "1"],
    ["AO_FLEET_OWNER_DIGEST_DAILY_CAP", "-1"],
    ["AO_FLEET_OWNER_DIGEST_DAILY_CAP", "1001"],
    ["AO_FLEET_OBSERVER_CAPACITY", "0"],
    ["AO_FLEET_OBSERVER_CAPACITY", "4097"],
    ["AO_FLEET_OBSERVER_MAX_RATE", "0"],
    ["AO_FLEET_OBSERVER_MAX_RATE", "1001"],
    ["AO_FLEET_OBSERVER_MAX_RATE", "2.5"],
    ["AO_FLEET_OBSERVER_MAX_RATE", "1e2"],
    ["AO_FLEET_OBSERVER_CONCURRENCY", "0"],
    ["AO_FLEET_OBSERVER_CONCURRENCY", "65"],
    ["AO_FLEET_RECONCILE_TIMEOUT_MS", "99"],
    ["AO_FLEET_RECONCILE_TIMEOUT_MS", "60001"],
    ["AO_FLEET_FORGE_TIMEOUT_MS", "999"],
    ["AO_FLEET_FORGE_TIMEOUT_MS", "300001"],
    ["AO_FLEET_CAPACITY", "no"],
    ["AO_FLEET_CAPACITY_PER_REPO", "0"],
    ["AO_FLEET_CAPACITY_PER_REPO", "257"],
    ["AO_FLEET_CAPACITY_LEASE_MS", "999"],
    ["AO_FLEET_CAPACITY_LEASE_MS", "86400001"],
    ["AO_FLEET_CAPACITY_WAIT_MS", "999"],
    ["AO_FLEET_CAPACITY_WAIT_MS", "3600001"],
  ] as const)
    assert.throws(
      () => resolveFleetConfig({ [name]: value }),
      (error: Error) => error.message.includes(name) && error.message.includes("action: set"),
    );
  const top = resolveFleetConfig({
    AO_FLEET_OBSERVER_CAPACITY: "4096",
    AO_FLEET_OBSERVER_MAX_RATE: "1000",
    AO_FLEET_OBSERVER_CONCURRENCY: "64",
    AO_FLEET_RECONCILE_TIMEOUT_MS: "60000",
    AO_FLEET_CAPACITY_PER_REPO: "256",
    AO_FLEET_CAPACITY_LEASE_MS: "86400000",
    AO_FLEET_CAPACITY_WAIT_MS: "3600000",
  });
  assert.deepEqual(
    [top.observer.capacity, top.observer.maxRate, top.observer.concurrency, top.observer.timeoutMs],
    [4096, 1000, 64, 60_000],
  );
  assert.deepEqual(top.capacity, {
    enabled: true,
    perRepo: 256,
    leaseMs: 86_400_000,
    waitMs: 3_600_000,
  });
  const low = resolveFleetConfig({
    AO_FLEET_OBSERVER_CONCURRENCY: "1",
    AO_FLEET_RECONCILE_TIMEOUT_MS: "100",
    AO_FLEET_CAPACITY_PER_REPO: "1",
    AO_FLEET_CAPACITY_LEASE_MS: "1000",
    AO_FLEET_CAPACITY_WAIT_MS: "1000",
  });
  assert.deepEqual(
    [low.observer.concurrency, low.observer.timeoutMs, low.capacity.perRepo],
    [1, 100, 1],
  );
  assert.deepEqual([low.capacity.leaseMs, low.capacity.waitMs], [1000, 1000]);
  // Zero is a valid cap: the digest then lists only policy reuses.
  assert.equal(resolveFleetConfig({ AO_FLEET_OWNER_DIGEST_DAILY_CAP: "0" }).digest.dailyCap, 0);
});
