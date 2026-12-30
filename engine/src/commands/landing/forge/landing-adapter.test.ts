// The `LandingAdapter` over the forge (#1525 `ports.ts`): the attested read through
// `_landing_forge_call(a, "read", attestation=...)`, whose ValueError the core sees as a
// `LandingError`, and the GitHub merge queue detection with its manual retry.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exec, ExecOutcome } from "../../../core/git-exec.ts";
import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import type { JsonObject } from "../ports.ts";
import { LandingError } from "../stop.ts";
import { GITHUB_QUEUE_QUERY, landingAdapter, LandingInvariant, queueRecovery } from "./entry.ts";
import type { GhContext } from "./entry.ts";
import { BASE, HEAD, ok } from "./landing-rows.test.ts";

const ADAPTER = "/opt/forge/adapter";
const ITEM = "forge.example/a/b#7";
const RANGE = { repo: "forge.example/a/b", target: ITEM, base: BASE, base_ref: "main", head: HEAD };

/** An adapter on scripted runs: what `act` returns or throws, and each spawn's argv and stdin. */
function scripted(a: LandArgs, outcomes: ExecOutcome[], act: (ports: GhContext) => unknown) {
  const runs = [...outcomes];
  const spawns: string[][] = [];
  const exec: Exec = (spawn) => {
    spawns.push([spawn.file, ...spawn.args, new TextDecoder().decode(spawn.input)]);
    const outcome = runs.shift();
    assert.ok(outcome, "unexpected run");
    return outcome;
  };
  const gh: GhContext = {
    exec,
    clock: { monotonic: () => 0 },
    probe: () => "runs",
    plain: () => true,
    cwd: "/repo",
    env: { PATH: "/bin" },
  };
  let result: unknown;
  try {
    result = act(gh);
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    result = error;
  }
  return { result, spawns, left: runs.length, a };
}

const read = (a: LandArgs, outcomes: ExecOutcome[], target: string, attestation?: JsonObject) =>
  scripted(a, outcomes, (gh) =>
    landingAdapter({ gh, readFile: () => new Uint8Array(), home: "/home/u" }, a).read(
      target,
      attestation,
    ),
  );

const executable = { target: ITEM, adapter: ADAPTER, operation: null, receipt: null };

void test("read sends the attestation as Python's dict and returns the range as JSON", () => {
  const attestation = {
    signal: "s",
    "n-1": 1,
    f: 1.5,
    e: 1e-7,
    l: [1, { a: null }],
    __proto__x: true,
  };
  // `2.5` is a float inside a list; an integral float defers (the test below).
  const echoed = JSON.stringify({ ...RANGE, attestation, draft: 1.5, checks: { x: [2.5] } });
  const done = read(executable, [ok(echoed)], ITEM, attestation);
  assert.deepEqual(done.spawns, [
    [
      ADAPTER,
      `{"operation": "read", "target": "${ITEM}", "attestation": {"signal": "s", "n-1": 1, ` +
        `"f": 1.5, "e": 1e-07, "l": [1, {"a": null}], "__proto__x": true}}`,
    ],
  ]);
  // The echoed attestation is dropped; floats come back as numbers.
  assert.deepEqual(done.result, { ...RANGE, draft: 1.5, checks: { x: [2.5] } });
  assert.equal(Object.getPrototypeOf(done.result), Object.prototype);
  const plain = read(executable, [ok(RANGE)], ITEM);
  assert.deepEqual(plain.spawns, [[ADAPTER, `{"operation": "read", "target": "${ITEM}"}`]]);
  assert.deepEqual(plain.result, RANGE);
});

void test("read asks for the target the core passes", () => {
  // The core passes `a.target` after land-check spelled it; Python reads the same attribute.
  const moved = read({ ...executable, target: "x" }, [ok(RANGE)], ITEM);
  assert.equal(moved.spawns[0]?.[1], `{"operation": "read", "target": "${ITEM}"}`);
  assert.deepEqual(moved.result, RANGE);
  // An unset target stays None, as the core passes it as "".
  const unset = read({ ...executable, target: null }, [ok(RANGE)], "");
  assert.equal(unset.spawns[0]?.[1], `{"operation": "read", "target": null}`);
});

void test("a ValueError from the read is the core's LandingError, with any recovery", () => {
  const changed = read(executable, [ok({ ...RANGE, attestation: { r: 2 } })], ITEM, { r: 1 });
  assert.ok(changed.result instanceof LandingError);
  assert.equal(
    changed.result.message,
    "verify the live review attestation for this forge item with the trusted executable adapter",
  );
  assert.equal(changed.result.recovery, undefined);
  const linked = read(
    { ...executable, operation: "merge" },
    [ok({ ...RANGE, linked_issues: "x" })],
    ITEM,
  );
  assert.ok(linked.result instanceof LandingError);
  assert.equal(linked.result.recovery, `"\${EDITOR:-vi}" ${ADAPTER}`);
  // Anything else stays what Python raises.
  const odd = read({ ...executable, forge_state: 5 }, [], ITEM);
  assert.ok(odd.result instanceof LandingInvariant, String(odd.result));
});

void test("read defers an attestation key a JavaScript object reorders", () => {
  for (const key of ["2", "0"]) {
    const done = read(executable, [ok(RANGE)], ITEM, { signal: "s", [key]: 1 });
    assert.ok(done.result instanceof Defer, key);
    assert.equal(done.left, 1);
  }
  // Nested objects reorder too.
  for (const attestation of [{ l: [{ b: 1, "1": 1 }] }, { d: { b: 1, "1": 1 } }]) {
    const done = read(executable, [ok(RANGE)], ITEM, attestation);
    assert.ok(done.result instanceof Defer, JSON.stringify(attestation));
  }
  const kept = read(executable, [ok({ ...RANGE, attestation: { "02": 1 } })], ITEM, { "02": 1 });
  assert.deepEqual(kept.result, RANGE);
  // An array index is below 2**32 - 1; a larger integer key keeps its place.
  for (const key of ["4294967295", "4294967296"]) {
    const attestation = { b: 1, [key]: 1 };
    const big = read(executable, [ok({ ...RANGE, attestation })], ITEM, attestation);
    assert.deepEqual(big.result, RANGE, key);
  }
  const last = read(executable, [ok(RANGE)], ITEM, { b: 1, "4294967294": 1 });
  assert.ok(last.result instanceof Defer, String(last.result));
});

void test("read keeps the read's queue, issues and body, and defers a body that is not text", () => {
  const extra = { merge_queue: true, linked_issues: ["forge.example/a/b#1"], body: "text" };
  const full = read(executable, [ok({ ...RANGE, ...extra })], ITEM);
  assert.deepEqual(full.result, { ...RANGE, ...extra });
  const odd = read(executable, [ok({ ...RANGE, body: 5 })], ITEM);
  assert.ok(odd.result instanceof Defer, String(odd.result));
});

const TARGET_ITEM = { repo: "github.com/o/r", itemId: "7" };
const QUEUE = { data: { repository: { mergeQueue: { id: "MQ_1" } } } };

void test("queue detects the branch's merge queue with the wait-checks deadline", () => {
  const a = { target: "github.com/o/r#7", adapter: "github", _wait_checks_deadline: 10 };
  const found = scripted(a, [ok(QUEUE)], (gh) =>
    landingAdapter({ gh, readFile: () => new Uint8Array(), home: undefined }, a).queue(
      TARGET_ITEM,
      "release/1",
    ),
  );
  assert.equal(found.result, true);
  const call = found.spawns[0] ?? [];
  assert.ok(call.includes(`query=${GITHUB_QUEUE_QUERY}`));
  assert.ok(call.includes("branch=release/1"), String(call));
  const unset = { ...a, _wait_checks_deadline: null };
  const none = scripted(unset, [ok(QUEUE)], (gh) =>
    landingAdapter({ gh, readFile: () => new Uint8Array(), home: undefined }, unset).queue(
      TARGET_ITEM,
      "main",
    ),
  );
  assert.equal(none.result, true);
  // A deadline already passed fails the detection before gh runs.
  const late = scripted({ ...a, _wait_checks_deadline: -1 }, [], (gh) =>
    landingAdapter(
      { gh, readFile: () => new Uint8Array(), home: undefined },
      { ...a, _wait_checks_deadline: -1 },
    ).queue(TARGET_ITEM, "main"),
  );
  assert.equal(late.result, null);
  const odd = scripted(a, [], (gh) =>
    landingAdapter(
      { gh, readFile: () => new Uint8Array(), home: undefined },
      { ...a, _wait_checks_deadline: "10" },
    ).queue(TARGET_ITEM, "main"),
  );
  assert.ok(odd.result instanceof LandingInvariant);
  assert.deepEqual(odd.spawns, []);
  const adapter = landingAdapter(
    { gh: {} as GhContext, readFile: () => new Uint8Array(), home: undefined },
    a,
  );
  const malformed = { repo: "o/r", itemId: "7" };
  assert.throws(() => adapter.queue(malformed, "é"), LandingInvariant);
  assert.throws(() => adapter.queueRecovery(malformed, "é"), LandingInvariant);
  assert.equal(adapter.queueRecovery(TARGET_ITEM, "main"), queueRecovery(TARGET_ITEM, "main"));
});

void test("read defers a float or an index key the range's JSON would not give back", () => {
  const range = JSON.stringify(RANGE).slice(0, -1);
  for (const extra of [
    '"checks": [{"name": "lint", "required": 1.0}]',
    '"checks": [{"0": 1}]',
    '"draft": -0.0',
    '"draft": NaN',
    '"draft": 1e16',
  ]) {
    const done = read(executable, [ok(`${range}, ${extra}}`)], ITEM);
    assert.ok(done.result instanceof Defer, extra);
  }
  const kept = read(executable, [ok(`${range}, "checks": [{"required": 1.5}]}`)], ITEM);
  assert.deepEqual(kept.result, { ...RANGE, checks: [{ required: 1.5 }] });
});
