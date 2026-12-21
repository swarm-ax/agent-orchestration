import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { DaemonRuntimeServices } from "../daemon-runtime-services.ts";
import { fleetDefaults, resolveFleetConfig } from "./config.ts";
import { FleetRuntime } from "./runtime.ts";

const advance = { repo: "org/repo", number: 1, state: "open", atMs: 1 } as const;
const merged = { ...advance, state: "merged" } as const;

function services(t: TestContext, env: Record<string, string> = {}, statePath?: string) {
  const instance = new DaemonRuntimeServices(
    undefined,
    statePath,
    new FleetRuntime(resolveFleetConfig(env)),
  );
  t.after(() => instance.close());
  return instance;
}

function envelopes(instance: DaemonRuntimeServices) {
  const first = instance.advanceObserverCursor(advance).envelope;
  const second = instance.advanceObserverCursor(merged).envelope;
  return [first, second].flatMap((envelope) => envelope ?? []);
}

void test("services default to the documented fleet budget", (t) => {
  for (const name of Object.keys(process.env).filter((key) => key.startsWith("AO_FLEET_")))
    t.mock.property(process.env, name, undefined);
  const instance = new DaemonRuntimeServices();
  t.after(() => instance.close());
  assert.deepEqual(instance.fleet.config, fleetDefaults);
});

void test("the observer kill switch stops cursor transitions and leaves the digest working", (t) => {
  const off = services(t, { AO_FLEET_OBSERVER: "off" });
  assert.deepEqual(off.advanceObserverCursor(advance), {
    changed: false,
    cursor: 0,
    envelope: null,
  });
  assert.equal(off.getObserverCursor().cursor, 0);
  const stored = envelopes(services(t));
  assert.equal(stored.length, 2);
  assert.equal(off.fleet.digest({ envelopes: stored }, 1).items.length, 2);
});

void test("the digest kill switch empties the digest and leaves the observer working", (t) => {
  const on = services(t, { AO_FLEET_DIGEST: "off" });
  const stored = envelopes(on);
  assert.equal(stored.length, 2);
  const result = on.fleet.digest(
    { envelopes: stored, policyReuses: [{ id: "p", policy: "x", atMs: 1 }] },
    1,
  );
  assert.deepEqual(
    [result.items.length, result.policyReuses.length, result.pushNotices.length],
    [0, 0, 0],
  );
  // Counterexample: with the switch on, the same input is reported.
  const live = services(t).fleet.digest(
    { envelopes: stored, policyReuses: [{ id: "p", policy: "x", atMs: 1 }] },
    1,
  );
  assert.deepEqual([live.items.length, live.policyReuses.length], [2, 1]);
});

void test("the configured daily cap reaches the digest", (t) => {
  const stored = envelopes(services(t));
  const [first] = stored;
  assert.ok(first !== undefined);
  const capped = services(t, { AO_FLEET_OWNER_DIGEST_DAILY_CAP: "1" }).fleet.digest(
    { envelopes: [...stored, { ...first, key: "other", number: 2 }] },
    1,
  );
  assert.deepEqual([capped.items.length, capped.suppressed, capped.cap], [1, 2, 1]);
});

void test("doctor reports the answering daemon without side effects", (t) => {
  const instance = services(t, {}, "/nonexistent/state.sqlite");
  const pid = process.pid;
  const entry = { service: "daemon", ownerWorktree: "/work/a", pid };
  assert.deepEqual(instance.fleet.doctor("/work/a", "/work/a"), [
    { ...entry, reusable: true, recommendedAction: "reuse" },
  ]);
  assert.deepEqual(instance.fleet.doctor("/work/a", "/work/b"), [
    { ...entry, reusable: false, recommendedAction: "ask-user" },
  ]);
  assert.equal(instance.status().effortCeilings, undefined);
});
