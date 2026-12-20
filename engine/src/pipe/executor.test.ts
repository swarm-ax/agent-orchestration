import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { IdempotencyConflictError, openStateStore, recordReceipt } from "../state-store/entry.ts";
import { checkPipeKillSwitch, executeBatch, executePipe, parseJsonlBatch } from "./executor.ts";

type StepExecutor = NonNullable<NonNullable<Parameters<typeof executePipe>[1]>["executor"]>;
type RawStepOutput = ReturnType<StepExecutor>;
import { postImplTemplate } from "./templates.ts";

function tempStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "orch-pipe-exec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStateStore(join(dir, "state.db"));
  t.after(() => store.close());
  return store;
}

function okJson(payload: unknown): RawStepOutput {
  return { exitCode: 0, stdout: JSON.stringify(payload), stderr: "" };
}

void test("executePipe runs PR lifecycle template in order with output passing in <= 5 calls", () => {
  const seen: { op: string; argv: string[] }[] = [];
  const executor: StepExecutor = (argv, ctx) => {
    seen.push({ op: ctx.operation, argv });
    if (ctx.operation === "handback") return okJson({ outcome: "ready" });
    if (ctx.operation === "scope") return okJson({ inScope: true });
    if (ctx.operation === "select") return okJson({ reviewer: "rev-a" });
    return okJson({ packed: true });
  };
  const result = executePipe(postImplTemplate({ repo: "example/repo" }), {
    executor,
    idempotencyKey: "pr-1",
    env: {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.ok(seen.length <= 5);
  assert.deepEqual(
    seen.map((entry) => entry.op),
    ["handback", "scope", "select", "review-pack"],
  );
  assert.equal(seen[0]?.argv.includes("--idempotency-key"), true);
  assert.equal(seen[0].argv.includes("pr-1:handback"), true);
  assert.equal(seen[2]?.argv.includes("--inScope"), true);
  assert.equal(seen[3]?.argv.includes("rev-a"), true);
});

void test("executePipe halts on first gate hold with exact exit code and action line", () => {
  const called: string[] = [];
  const holdLine = "action: hold awaiting independent review";
  const executor: StepExecutor = (_argv, ctx) => {
    called.push(ctx.stepId);
    if (ctx.stepId === "scope") {
      return { exitCode: 3, stdout: "", stderr: holdLine + "\n" };
    }
    return okJson({ outcome: "ready" });
  };
  const result = executePipe(postImplTemplate({ repo: "example/repo" }), { executor, env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 3);
  assert.equal(result.haltedAt, "scope");
  assert.equal(result.action, holdLine);
  assert.deepEqual(called, ["handback", "scope"]);
  assert.deepEqual(
    result.steps.map((step) => [step.id, step.status]),
    [
      ["handback", "completed"],
      ["failure", "skipped"],
      ["scope", "held"],
      ["select", "skipped"],
      ["pack", "skipped"],
    ],
  );
  assert.equal(result.steps[4]?.status === "skipped" ? result.steps[4].reason : undefined, "hold");
});

void test("executePipe treats action: hold with exit 0 as a hold and never bypasses", () => {
  const called: string[] = [];
  const executor: StepExecutor = (_argv, ctx) => {
    called.push(ctx.stepId);
    if (ctx.stepId === "first")
      return { exitCode: 0, stdout: "action: hold gate check\n", stderr: "" };
    return okJson({ ok: true });
  };
  const result = executePipe(
    {
      steps: [
        { id: "first", operation: "check" },
        { id: "second", operation: "land", after: ["first"] },
      ],
    },
    { executor, env: {} },
  );
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 3);
  assert.equal(result.action, "action: hold gate check");
  assert.deepEqual(called, ["first"]);
});

void test("executePipe replays completed steps via StateStore without double-executing", (t) => {
  const store = tempStore(t);
  let calls = 0;
  const executor: StepExecutor = () => {
    calls++;
    return okJson({ outcome: "done", n: calls });
  };
  const spec = { steps: [{ id: "step1", operation: "mutate", args: { target: "a" } }] };
  const first = executePipe(spec, {
    executor,
    idempotencyKey: "k1",
    store,
    nowMs: () => 1000,
    env: {},
  });
  const second = executePipe(spec, {
    executor,
    idempotencyKey: "k1",
    store,
    nowMs: () => 2000,
    env: {},
  });
  assert.equal(calls, 1);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.steps[0]?.status === "completed" ? second.steps[0].replayed : false, true);
  assert.throws(
    () =>
      executePipe(
        { steps: [{ id: "step1", operation: "mutate", args: { target: "b" } }] },
        { executor, idempotencyKey: "k1", store, nowMs: () => 3000, env: {} },
      ),
    IdempotencyConflictError,
  );
});

void test("parseJsonlBatch validates bounds, structure, and duplicates", () => {
  const steps = parseJsonlBatch(
    '{"id":"a","operation":"status","args":{"json":true}}\n{"operation":"check"}\n',
  );
  assert.deepEqual(steps, [
    { id: "a", operation: "status", args: { json: true } },
    { id: "step-2", operation: "check", args: {} },
  ]);
  for (const bad of [
    "",
    "\n",
    '{"operation":"a"}\n\n{"operation":"b"}',
    "not json",
    "[]",
    '{"operation":""}',
    '{"id":"x","operation":"a"}\n{"id":"x","operation":"b"}',
    '{"operation":"a","args":{"__proto__":{}}}',
  ]) {
    assert.throws(() => parseJsonlBatch(bad));
  }
  assert.throws(() => parseJsonlBatch('{"operation":"a"}\n', { maxLineBytes: 5 }));
  assert.throws(() => parseJsonlBatch('{"operation":"a"}\n', { maxInputBytes: 5 }));
  assert.throws(() => parseJsonlBatch('{"operation":"a"}\n{"operation":"b"}\n', { maxSteps: 1 }));
});

void test("executeBatch stops on first hold, skips remaining steps, and honors dry-run", () => {
  const steps = parseJsonlBatch(
    [
      '{"id":"s1","operation":"dispatch","args":{"item":"1"}}',
      '{"id":"s2","operation":"review-action","args":{"pr":42}}',
      '{"id":"s3","operation":"land-check","args":{"pr":42}}',
    ].join("\n"),
  );
  const dry = executeBatch(steps, { dryRun: true, idempotencyKey: "b1", env: {} });
  assert.equal(dry.ok, true);
  assert.equal(dry.exitCode, 0);
  assert.deepEqual(
    dry.results.map((r) => r.status),
    ["dry-run", "dry-run", "dry-run"],
  );

  const called: string[] = [];
  const held = executeBatch(steps, {
    env: {},
    executor: (_argv, ctx) => {
      called.push(ctx.stepId);
      if (ctx.stepId === "s2") {
        return { exitCode: 3, stdout: "", stderr: "action: hold review pending\n" };
      }
      return okJson({ ok: true });
    },
  });
  assert.equal(held.ok, false);
  assert.equal(held.exitCode, 3);
  assert.equal(held.haltedAt, "s2");
  assert.equal(held.action, "action: hold review pending");
  assert.deepEqual(called, ["s1", "s2"]);
  assert.deepEqual(
    held.results.map((r) => r.status),
    ["completed", "held", "skipped"],
  );
  assert.equal(held.results[2]?.status === "skipped" ? held.results[2].reason : undefined, "hold");
});

void test("checkPipeKillSwitch blocks live execution when AO_PIPE=0", () => {
  assert.throws(
    () => checkPipeKillSwitch({ AO_PIPE: "0" }),
    (error: unknown) => error instanceof Error && error.message.includes("AO_PIPE=0"),
  );
  assert.doesNotThrow(() => checkPipeKillSwitch({}));
});

void test("gate operations always revalidate instead of trusting cached StateStore success", (t) => {
  const store = tempStore(t);
  for (const op of ["land-check", "select", "dispatch-check", "review-round"]) {
    const key = `reval:${op}`;
    recordReceipt(store, {
      key: `${key}:gate`,
      fingerprint: "stale-fingerprint",
      responseJson: JSON.stringify({
        id: "gate",
        operation: op,
        status: "completed",
        exitCode: 0,
        output: {},
        stdout: "",
        replayed: false,
      }),
      nowMs: 1000,
      ttlMs: 60_000,
    });
    const called: string[] = [];
    const result = executePipe(
      {
        steps: [
          { id: "gate", operation: op, args: { ref: "pr-1" } },
          { id: "after", operation: "status", after: ["gate"] },
        ],
      },
      {
        store,
        idempotencyKey: key,
        nowMs: () => 2000,
        env: {},
        executor: (argv, ctx) => {
          called.push(ctx.stepId);
          assert.equal(argv.includes("--idempotency-key"), true);
          return { exitCode: 3, stdout: "", stderr: "action: hold stale approval\n" };
        },
      },
    );
    assert.deepEqual(called, ["gate"]);
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 3);
    assert.equal(result.haltedAt, "gate");
    assert.equal(result.action, "action: hold stale approval");
    assert.equal(result.steps[1]?.status, "skipped");
  }
});

void test("stdout action: hold takes priority over stderr non-hold action advisory", () => {
  const result = executePipe(
    { steps: [{ id: "g", operation: "land-check" }] },
    {
      env: {},
      executor: () => ({
        exitCode: 17,
        stdout: "action: hold review required\n",
        stderr: "action: warn minor note\n",
      }),
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 17);
  assert.equal(result.action, "action: hold review required");
});
