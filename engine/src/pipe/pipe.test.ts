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
  assert.equal(
    validateDag(batchDispatchTemplate({ items: [{ spec: "a.launch.yaml" }], maxIterations: 64 }))
      .length,
    1,
  );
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

const impl = {
  ref: "PR-1",
  report: "r.txt",
  base: "origin/main",
  implementer: "claude-opus-5-5",
  available: "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  complexity: "standard",
  risk: "low",
};
const review = { ref: "PR-1", risk: "low", result: "clean" };

void test("built-in templates map to real orch.py operations and execute their intended paths", async () => {
  const cases = [
    { spec: postImplTemplate(impl), names: ["handback", "scope", "select"] },
    {
      spec: batchDispatchTemplate({
        items: [{ spec: "a.launch.yaml" }, { spec: "b.launch.yaml" }],
      }),
      names: ["launch", "launch"],
    },
    { spec: postReviewTemplate(review), names: ["review-round", "land-check"] },
  ];
  for (const { spec, names } of cases) {
    const calls: string[] = [];
    const runner: DagRunner = (operation) => {
      calls.push(operation);
      if (operation === "handback") return { action: "action: verify delivery for PR-1 using x" };
      if (operation === "scope") return { action: "action: ok" };
      return { action: "action: review complete" };
    };
    assert.equal(validateDag(spec).length, spec.steps.length);
    assert.equal((await executeDag(spec, runner)).ok, true);
    assert.deepEqual(calls, names);
  }
  assert.deepEqual(resolveTemplate("@post-impl", impl), cases[0]?.spec);
  assert.deepEqual(resolveTemplate("@post-review", review), cases[2]?.spec);
  assert.throws(() => resolveTemplate("@missing", {}), withMessage("Unknown pipe template"));
});

void test("template args use real primitive flags and list flags stay one flag with many values", () => {
  const [, scope, select] = postImplTemplate({
    ...impl,
    expect: ["src/**", "tests/**"],
    paths: ["a.ts"],
    "repo-dir": "/repo",
    "expect-pr": true,
  }).steps;
  assert.deepEqual(scope?.args, {
    argv: ["--expect", "src/**", "tests/**"],
    base: "origin/main",
    "repo-dir": "/repo",
  });
  assert.deepEqual(select?.args, {
    argv: ["--paths", "a.ts"],
    ref: "PR-1",
    implementer: "claude-opus-5-5",
    available: impl.available,
    complexity: "standard",
    risk: "low",
    "repo-dir": "/repo",
    role: "reviewer",
  });
  const { steps } = batchDispatchTemplate({
    available: "claude:claude-opus-5-5",
    items: [{ spec: "a.yaml", harness: "t3", paths: ["x", "y"] }],
  });
  assert.deepEqual(steps[0]?.args, {
    argv: ["a.yaml", "--paths", "x", "y"],
    available: "claude:claude-opus-5-5",
    harness: "t3",
  });
});

void test("template params are validated strictly", () => {
  for (const [name, params, message] of [
    ["@post-impl", {}, "requires params: ref, report, base"],
    ["@post-impl", { ...impl, repo: "x" }, "unknown params repo"],
    ["@post-impl", { ...impl, base: "" }, "invalid values for base"],
    ["@post-impl", { ...impl, expect: "src/**" }, "invalid values for expect"],
    ...(
      [
        ["ref", false],
        ["ref", 7],
        ["ref", ["a", "b"]],
        ["ref", { a: 1 }],
        ["ref", "bad\u0000ref"],
        ["ref", "two\nlines"],
        ["base", false],
        ["risk", true],
        ["risk", "-low"],
        ["expect-pr", "yes"],
        ["max-files", "20"],
        ["max-files", -1],
        ["max-lines", 1.5],
        ["paths", ["a.ts", "--override", "claude:claude-opus-5-5@low"]],
        ["expect", ["src/**", "--help"]],
      ] as const
    ).map(
      ([flag, value]) =>
        ["@post-impl", { ...impl, [flag]: value }, `invalid values for ${flag}`] as const,
    ),
    ["@post-review", { ...review, dirty: "yes" }, "invalid values for dirty"],
    ["@post-review", { ...review, evidence: ["ok", "--receipt"] }, "invalid values for evidence"],
    ["@batch-dispatch", { items: [{ spec: "--help" }] }, "item 0 requires a spec"],
    [
      "@batch-dispatch",
      { items: [{ spec: "a", paths: ["x", "--out"] }] },
      "invalid values for paths",
    ],
    ["@post-review", { ref: "PR-1", risk: "low" }, "requires params: result"],
    // A pipe decides; it never lands. These land-check flags are not routable.
    ["@post-review", { ...review, operation: "merge" }, "unknown params operation"],
    ["@batch-dispatch", { items: [] }, "requires 1 to"],
    ["@batch-dispatch", { items: [null] }, "item 0 requires a spec"],
    ["@batch-dispatch", { items: [{ job: "x" }] }, "item 0 requires a spec"],
    ["@batch-dispatch", { items: [{ spec: "a", bogus: 1 }] }, "unknown params bogus"],
    ["@batch-dispatch", { items: [{ spec: "a" }], maxIterations: "2" }, "positive integer"],
    ["@batch-dispatch", { items: [{ spec: "a" }, { spec: "b" }], maxIterations: 1 }, "1 to 1"],
  ] as const) {
    assert.throws(() => resolveTemplate(name, params), withMessage(message), `${name} ${message}`);
  }
});

void test("startsWith guards run a step only when the bound text has the prefix", async () => {
  const spec: DagSpec = {
    steps: [
      { id: "a", operation: "a", outputs: ["action"] },
      {
        id: "b",
        operation: "b",
        when: { op: "startsWith", value: "$a.action", operand: ["action: go", "action: run"] },
      },
    ],
  };
  for (const [action, ran] of [
    ["action: go now", true],
    ["action: run now", true],
    ["action: stop", false],
  ] as const) {
    const calls: string[] = [];
    await executeDag(spec, (operation) => {
      calls.push(operation);
      return { action };
    });
    assert.equal(calls.includes("b"), ran);
  }
});

void test("executeDag stops at a gate that does not clear instead of failing on a missing binding", async () => {
  const gated = postImplTemplate(impl);
  const run = (action: string) => {
    const calls: string[] = [];
    const runner: DagRunner = (operation) => {
      calls.push(operation);
      return { action: operation === "handback" ? action : "action: ok" };
    };
    return { calls, result: executeDag(gated, runner) };
  };
  const stopped = run("action: continue (1 of 3)");
  const { steps, ok } = await stopped.result;
  assert.equal(ok, false);
  assert.deepEqual(stopped.calls, ["handback"]);
  assert.deepEqual(
    steps.map((step) => step.status),
    ["completed", "failed", "skipped"],
  );
  assert.deepEqual(steps[1], {
    id: "scope",
    status: "failed",
    error: "Guard for scope did not clear",
  });
  const advanced = run("action: review the delivery evidence for PR-1");
  assert.equal((await advanced.result).ok, true);
  assert.deepEqual(advanced.calls, ["handback", "scope", "select"]);
  // Without a gate a skipped producer skips its dependents, as before, and never throws.
  const loose: DagSpec = {
    steps: [
      { id: "a", operation: "a", outputs: ["x"], when: { op: "falsy", value: true } },
      { id: "b", operation: "b", when: { op: "truthy", value: "$a.x" } },
    ],
  };
  const skipped = await executeDag(loose, () => assert.fail("runner was called"));
  assert.deepEqual(
    skipped.steps.map((step) => step.status),
    ["skipped", "skipped"],
  );
  assert.throws(
    () => validateDag({ steps: [{ id: "g", operation: "g", gate: true }] }),
    withMessage("requires a guard"),
  );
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
