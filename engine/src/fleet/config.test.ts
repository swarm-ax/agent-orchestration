import assert from "node:assert/strict";
import test from "node:test";

import { fleetDefaults, observerShaper, resolveFleetConfig } from "./config.ts";

const oldBudget = { enabled: true, capacity: 16, maxRate: 16 };

// Drain 100 cold repos at P2 on a fake clock, ticking every 100 ms; returns elapsed ms.
function coldBoardMs(budget: { capacity: number; maxRate: number }): number {
  let now = 0;
  const shaper = observerShaper({ enabled: true, ...budget }, () => now);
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
  });
  assert.equal(config.digest.dailyCap, 9);
  assert.deepEqual(config.observer, { enabled: true, capacity: 200, maxRate: 30 });
});

void test("kill switches are independent", () => {
  const observerOff = resolveFleetConfig({ AO_FLEET_OBSERVER: "off" });
  assert.deepEqual([observerOff.observer.enabled, observerOff.digest.enabled], [false, true]);
  const digestOff = resolveFleetConfig({ AO_FLEET_DIGEST: "off" });
  assert.deepEqual([digestOff.observer.enabled, digestOff.digest.enabled], [true, false]);
  assert.equal(resolveFleetConfig({ AO_FLEET_DIGEST: "on" }, digestOff).digest.enabled, true);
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
  ] as const)
    assert.throws(
      () => resolveFleetConfig({ [name]: value }),
      (error: Error) => error.message.includes(name) && error.message.includes("action: set"),
    );
  const top = resolveFleetConfig({
    AO_FLEET_OBSERVER_CAPACITY: "4096",
    AO_FLEET_OBSERVER_MAX_RATE: "1000",
  });
  assert.deepEqual([top.observer.capacity, top.observer.maxRate], [4096, 1000]);
  // Zero is a valid cap: the digest then lists only policy reuses.
  assert.equal(resolveFleetConfig({ AO_FLEET_OWNER_DIGEST_DAILY_CAP: "0" }).digest.dailyCap, 0);
});
