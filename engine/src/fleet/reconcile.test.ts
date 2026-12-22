import assert from "node:assert/strict";
import test from "node:test";

import { FakeForge } from "../../tooling/tests/fake-forge.ts";
import { fleetDefaults, forgeToken, resolveFleetConfig } from "./config.ts";
import { reconcileFleet } from "./reconcile.ts";
import { FleetRuntime } from "./runtime.ts";

function setup(state?: (repo: string, number: number) => "OPEN" | "CLOSED" | "MERGED" | null) {
  const forge = new FakeForge({ latencyMs: 0, ...(state === undefined ? {} : { state }) });
  const runtime = new FleetRuntime(fleetDefaults, {
    fetchImpl: forge.fetch,
    token: "s3cret",
  });
  const observer = runtime.createObserver(runtime.observerShaper());
  const deps = runtime.reconcileDeps(observer);
  return { forge, runtime, deps };
}

void test("answers in the observer cache shape orch_item_refs.py reads", async () => {
  const { forge, deps } = setup((_repo, number) => (number === 2 ? "MERGED" : "CLOSED"));
  const result = await reconcileFleet(deps, { "org/a": [2, 1, 2] }, 1_000);
  assert.ok(!result.fallback);
  assert.deepEqual(Object.keys(result.states["org/a"] ?? {}), ["1", "2"]);
  const entry = result.states["org/a"]?.["2"];
  assert.deepEqual([entry?.state, entry?.stale], ["merged", false]);
  // ISO 8601 with an explicit UTC offset, as _fresh_forge_state requires.
  assert.equal(new Date(entry?.ts ?? "").toISOString(), entry?.ts);
  assert.equal(result.states["org/a"]?.["1"]?.state, "closed");
  assert.deepEqual(result.missing, {});
  assert.equal(forge.calls, 1, "duplicates collapse into one batched request");
  assert.deepEqual(forge.authorization, ["Bearer s3cret"]);
  // The transition cursor advanced once per newly observed ref.
  assert.equal(result.cursor, 2);
});

void test("kill switch AO_FLEET_OBSERVER=off answers fallback without forge traffic", async () => {
  const { forge, deps } = setup();
  assert.deepEqual(await reconcileFleet({ ...deps, enabled: false }, { "org/a": [1] }, 1_000), {
    fallback: true,
    reason: "observer-off",
  });
  assert.equal(forge.calls, 0);
  // The capacity switch is independent of the observer switch.
  const off = resolveFleetConfig({ AO_FLEET_OBSERVER: "off" });
  assert.equal(
    new FleetRuntime(off, { token: "t" }).capacity.claim("a", "o/r", 0).reason,
    "granted",
  );
});

void test("without a forge credential the caller keeps its own path", async () => {
  const { forge, deps } = setup();
  const result = await reconcileFleet({ ...deps, token: undefined }, { "org/a": [1] }, 1_000);
  assert.deepEqual(result, { fallback: true, reason: "no-forge-token" });
  assert.equal(forge.calls, 0);
});

void test("a failing repository is reported missing without failing the others", async () => {
  const { forge, deps, runtime } = setup((repo, number) =>
    repo === "org/b" && number === 9 ? null : "OPEN",
  );
  forge.erroring.add("org/bad");
  // Throttle every repo to 1 slot: errors must not hand slots back.
  for (const repo of ["org/a", "org/bad", "not a repo/x/y"]) {
    runtime.capacity.observe(repo, true);
    runtime.capacity.observe(repo, true);
  }
  const result = await reconcileFleet(
    deps,
    { "org/a": [1], "org/bad": [3, 1], "org/b": [9, 8], "not a repo/x/y": [1] },
    1_000,
  );
  assert.ok(!result.fallback);
  assert.deepEqual(Object.keys(result.states).sort(), ["org/a", "org/b"]);
  assert.deepEqual(result.missing, { "org/bad": [1, 3], "org/b": [9], "not a repo/x/y": [1] });
  assert.equal(result.timedOut, false);
  // GraphQL and invalid-repo errors are neither contention nor a clean answer.
  assert.equal(runtime.capacity.limit("org/bad"), 1);
  assert.equal(runtime.capacity.limit("not a repo/x/y"), 1);
  // Counterexample: the live answer for org/a gives one slot back.
  assert.equal(runtime.capacity.limit("org/a"), 2);
});

void test("the forge credential is GH_TOKEN, then GITHUB_TOKEN, else none", () => {
  assert.equal(forgeToken({ GH_TOKEN: " a ", GITHUB_TOKEN: "b" }), "a");
  assert.equal(forgeToken({ GH_TOKEN: " ", GITHUB_TOKEN: "b" }), "b");
  assert.equal(forgeToken({ GITHUB_TOKEN: "b" }), "b");
  assert.equal(forgeToken({ GH_TOKEN: "", GITHUB_TOKEN: "\t" }), undefined);
  assert.equal(forgeToken({}), undefined);
  // An explicit undefined credential is honored, not replaced by the environment.
  assert.equal(new FleetRuntime(fleetDefaults, { token: undefined }).forgeToken, undefined);
});
