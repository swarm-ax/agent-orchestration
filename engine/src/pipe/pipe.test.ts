import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";

import {
  batchDispatchTemplate,
  evaluateEffortClamp,
  executeDag,
  planAutoHeal,
  postImplTemplate,
  postReviewTemplate,
  resolveTemplate,
  validateDag,
} from "./entry.ts";
import type { DagJournal, DagRunner, DagSpec } from "./entry.ts";

function withMessage(expected: string): (error: unknown) => boolean {
  return (error) => error instanceof Error && error.message.includes(expected);
}

const source = { id: "source", operation: "read", outputs: ["value"] };
const next = { id: "next", operation: "use" };
const loop = { id: "loop", operation: "use", args: { value: "$item.value" } };

void test("validation rejects duplicate IDs, cycles and unknown dependencies", () => {
  assert.throws(() => validateDag({ steps: [source, source] }), withMessage("Duplicate"));
  assert.throws(
    () =>
      validateDag({
        steps: [
          { ...source, after: ["next"] },
          { ...next, args: { v: "$source.value" } },
        ],
      }),
    withMessage("cycle"),
  );
  assert.throws(
    () => validateDag({ steps: [{ ...next, after: ["missing"] }] }),
    withMessage("Unknown dependency"),
  );
});

void test("validation rejects unknown and prototype-sensitive binding paths", () => {
  for (const value of ["$missing.value", "$source.missing", "$source", "$item", "$item.value"]) {
    assert.throws(
      () => validateDag({ steps: [source, { ...next, args: { value } }] }),
      withMessage("Unknown binding"),
    );
  }
  for (const value of [
    "$source.__proto__",
    "$source.value.constructor",
    "$source.value.prototype",
  ]) {
    assert.throws(
      () => validateDag({ steps: [source, { ...next, args: { value } }] }),
      withMessage("Invalid binding"),
    );
  }
});

void test("execution resolves nested own fields and never consults inherited fields", async () => {
  const runner: DagRunner = (operation, args) =>
    operation === "read" ? { value: { nested: ["resolved"] } } : args;
  const result = await executeDag(
    { steps: [{ ...next, args: { value: ["$source.value.nested.0"] } }, source] },
    runner,
  );
  assert.deepEqual(result.steps, [
    { id: "source", status: "completed", output: { value: { nested: ["resolved"] } } },
    { id: "next", status: "completed", output: { value: ["resolved"] } },
  ]);
  const missing = await executeDag(
    { steps: [source, { ...next, args: { value: "$source.value.toString" } }] },
    runner,
  );
  assert.deepEqual(missing.steps.at(-1), {
    id: "next",
    status: "failed",
    error: "Missing binding: $source.value.toString",
  });
});

void test("all guard operators evaluate declarative operands", async () => {
  const spec: DagSpec = {
    steps: [
      source,
      { ...next, id: "equals", when: { op: "equals", value: "$source.value", operand: 1 } },
      { ...next, id: "notEquals", when: { op: "notEquals", value: "$source.value", operand: 1 } },
      { ...next, id: "truthy", when: { op: "truthy", value: "$source.value" } },
      { ...next, id: "falsy", when: { op: "falsy", value: "$source.value" } },
      { ...next, id: "in", when: { op: "in", value: "$source.value", operand: [0, 1] } },
    ],
  };
  const result = await executeDag(spec, () => ({ value: 1 }));
  assert.deepEqual(
    result.steps.map((step) => [step.id, step.status]),
    [
      ["source", "completed"],
      ["equals", "completed"],
      ["notEquals", "skipped"],
      ["truthy", "completed"],
      ["falsy", "skipped"],
      ["in", "completed"],
    ],
  );
});

void test("for_each requires a bound and checks the entire array before dispatch", async () => {
  for (const limit of [undefined, 0, Infinity, 17]) {
    const maxIterations = limit as number;
    assert.throws(
      () => validateDag({ steps: [{ ...loop, for_each: { items: [], maxIterations } }] }),
      withMessage("maxIterations"),
    );
  }
  assert.throws(() => validateDag({ steps: [], maxIterations: 65 }), withMessage("maxIterations"));
  const steps = [{ ...loop, for_each: { items: [{ value: 1 }, { value: 2 }], maxIterations: 1 } }];
  const result = await executeDag({ steps }, () => assert.fail("runner was called"));
  assert.equal(result.ok, false);
  assert.deepEqual(result.steps, [
    { id: "loop", status: "failed", error: "for_each requires an array of at most 1 items" },
  ]);
  assert.equal(validateDag(batchDispatchTemplate({ items: [], maxIterations: 64 })).length, 1);
});

void test("resume retains completed steps and loop iterations and retries the failed iteration", async () => {
  const journal: DagJournal = new Map();
  const options = { idempotencyKey: "run:one", journal };
  const calls: string[] = [];
  let fail = true;
  const runner: DagRunner = (operation, args, { iteration }) => {
    calls.push(iteration === undefined ? operation : `${operation}:${iteration}`);
    if (iteration === 1 && fail) throw new Error("try again");
    return args;
  };
  const spec = {
    steps: [
      source,
      {
        ...loop,
        after: ["source"],
        for_each: { items: [{ value: 1 }, { value: 2 }], maxIterations: 2 },
      },
      { ...next, args: { results: "$loop.items" } },
    ],
  };
  const first = await executeDag(spec, runner, options);
  assert.deepEqual(
    first.steps.map(({ status }) => status),
    ["completed", "failed", "skipped"],
  );
  assert.deepEqual(
    [...journal.values()].map(({ result }) => result.status),
    ["completed", "failed", "skipped"],
  );
  fail = false;
  const resumed = await executeDag(spec, runner, options);
  assert.equal(resumed.ok, true);
  assert.deepEqual(resumed.steps.at(-1), {
    id: "next",
    status: "completed",
    output: { results: [{ value: 1 }, { value: 2 }] },
  });
  assert.deepEqual(await executeDag(spec, runner, options), resumed);
  assert.deepEqual(calls, ["read", "use:0", "use:1", "use:1", "use"]);
});

void test("concurrent runs cannot use the same journal key", async () => {
  const options = { idempotencyKey: "run", journal: new Map() };
  const spec = { steps: [source] };
  const first = executeDag(spec, () => ({ value: 1 }), options);
  await assert.rejects(
    executeDag(spec, () => assert.fail("duplicated work"), options),
    withMessage("already running"),
  );
  assert.equal((await first).ok, true);
});

void test("output projection keeps whole UTF-8 records within the byte budget", async () => {
  const spec = { steps: [source, next] };
  const runner: DagRunner = (operation) => ({
    value: "🍊".repeat(operation === "read" ? 2 : 1024),
  });
  const result = await executeDag(spec, runner);
  const wire = Buffer.from(JSON.stringify(result), "utf8");
  assert.ok(wire.length <= 2048);
  assert.deepEqual(JSON.parse(wire.toString("utf8")), {
    ok: true,
    steps: [{ id: "source", status: "completed", output: { value: "🍊🍊" } }],
    truncated: true,
    omitted: 1,
  });
  await assert.rejects(
    executeDag(spec, () => assert.fail("runner was called"), { maxOutputBytes: 1 }),
    withMessage("maxOutputBytes"),
  );
});

void test("built-in templates validate and execute their intended paths", async () => {
  const cases = [
    { spec: postImplTemplate({}), names: ["handback", "scope", "select", "review-pack"] },
    {
      spec: batchDispatchTemplate({ items: [{ job: "a" }, { job: "b" }] }),
      names: ["dispatch", "dispatch"],
    },
    { spec: postReviewTemplate({}), names: ["review-action", "land-check"] },
  ];
  for (const { spec, names } of cases) {
    const calls: string[] = [];
    const runner: DagRunner = (operation) => {
      calls.push(operation);
      if (operation === "handback") return { outcome: "ready" };
      if (operation === "scope") return { inScope: true };
      if (operation === "select") return { reviewer: "reviewer" };
      return { action: "land" };
    };
    assert.equal(validateDag(spec).length, spec.steps.length);
    assert.equal((await executeDag(spec, runner)).ok, true);
    assert.deepEqual(calls, names);
  }
  assert.deepEqual(resolveTemplate("@post-impl", {}), cases[0]?.spec);
  assert.deepEqual(
    resolveTemplate("@batch-dispatch", { items: [{ job: "a" }, { job: "b" }] }),
    cases[1]?.spec,
  );
  assert.deepEqual(resolveTemplate("@post-review", {}), cases[2]?.spec);
  assert.throws(() => resolveTemplate("@missing", {}), withMessage("Unknown pipe template"));
});

void test("heal plan coalesces errors and bounds fetch-only commands", () => {
  const errors = [
    { code: "review", repair: "Request a review." },
    { code: "remote", repair: "Configure origin." },
  ];
  const plan = planAutoHeal({
    missingShas: ["-cabc123", "ZZZZZZZ", "abc123", "abc1234\n", "ABC1234", "abc1234"],
    errors,
  });
  assert.deepEqual(plan.healed, [
    {
      sha: "abc1234",
      command: [
        "git",
        "fetch",
        "--no-tags",
        "--refmap=",
        "--no-recurse-submodules",
        "--no-prune",
        "--no-prune-tags",
        "origin",
        "abc1234",
      ],
    },
  ]);
  assert.deepEqual(plan.repairs.slice(0, 2), errors);
  assert.deepEqual(
    plan.repairs.slice(2).map(({ code }) => code),
    Array.from({ length: 4 }, () => "invalid-sha"),
  );
  const batch = planAutoHeal({
    missingShas: Array.from({ length: 17 }, (_, index) => index.toString(16).padStart(7, "0")),
  });
  assert.equal(batch.healed.length, 16);
  assert.deepEqual(
    batch.repairs.map(({ code }) => code),
    ["fetch-limit"],
  );
});

void test("effort only tolerates fresh non-strict clamps that satisfy the floor", () => {
  const input = {
    requestedEffort: "ultra",
    observedEffort: "max",
    tierFloorEffort: "xhigh",
    nowMs: 11,
    expiresAtMs: 12,
  };
  assert.deepEqual(evaluateEffortClamp(input), {
    allow: true,
    advisory: "Observed max effort meets the xhigh floor.",
  });
  const cases = [
    [{ strictEffort: true }, "strict-effort"],
    [{ observedEffort: "high" }, "below-floor"],
    [{ nowMs: 12 }, "stale-effort"],
    [{ observedEffort: "constructor" }, "unknown-effort"],
  ] as const;
  for (const [override, reason] of cases) {
    const result = evaluateEffortClamp({ ...input, ...override });
    assert.equal(result.allow, false);
    assert.equal(result.reason, reason);
  }
  assert.deepEqual(evaluateEffortClamp({ ...input, observedEffort: "ultra", strictEffort: true }), {
    allow: true,
  });
});
