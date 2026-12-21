import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { IdempotencyConflictError, openStateStore, recordReceipt } from "../state-store/entry.ts";
import {
  checkPipeKillSwitch,
  executeBatch,
  executePipe,
  parseJsonlBatch,
  validatePipe,
} from "./executor.ts";
import type { DagObject } from "./executor.ts";

type StepExecutor = NonNullable<NonNullable<Parameters<typeof executePipe>[1]>["executor"]>;
type RawStepOutput = ReturnType<StepExecutor>;
import { batchDispatchTemplate, postImplTemplate, postReviewTemplate } from "./templates.ts";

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

const impl = {
  ref: "PR-1",
  report: "r.txt",
  base: "origin/main",
  implementer: "claude-opus-5-5",
  available: "claude:claude-opus-5-5",
  complexity: "standard",
  risk: "low",
};
const text = (stdout: string, exitCode = 0, stderr = ""): RawStepOutput => ({
  exitCode,
  stdout,
  stderr,
});
const DELIVERY = "action: verify delivery for PR-1 using the 1 detected pull request";

void test("executePipe runs @post-impl on real primitive text in order in <= 5 calls", () => {
  const seen: { op: string; argv: string[] }[] = [];
  const executor: StepExecutor = (argv, ctx) => {
    seen.push({ op: ctx.operation, argv });
    if (ctx.operation === "handback") return text(`handback: delivery detected\n${DELIVERY}\n`);
    if (ctx.operation === "scope") return text("files: 2\naction: ok\n");
    return text("VERDICT: ...\naction: dispatch reviewer codex/gpt-6-2-sol @ low now\n");
  };
  const result = executePipe(postImplTemplate(impl), { executor, idempotencyKey: "pr-1", env: {} });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.ok(seen.length <= 5);
  assert.deepEqual(
    seen.map((entry) => entry.op),
    ["handback", "scope", "select"],
  );
  assert.deepEqual(seen[0]?.argv.slice(0, 5), ["handback", "--ref", "PR-1", "--report", "r.txt"]);
  assert.equal(seen[0].argv.at(-1), "pr-1:handback");
  assert.equal(seen[2]?.argv.includes("reviewer"), true);
  const scope = result.steps[1];
  assert.equal(scope?.status === "completed" ? scope.output.action : undefined, "action: ok");
});

void test("executePipe @post-impl halts with the handback decision when it is not a verified delivery", () => {
  const called: string[] = [];
  const said = "action: continue (1 of 3) on claude:opus for PR-1";
  const executor: StepExecutor = (_argv, ctx) => {
    called.push(ctx.operation);
    return text(`${said}\n`);
  };
  const result = executePipe(postImplTemplate(impl), { executor, env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 3);
  assert.equal(result.haltedAt, "scope");
  assert.equal(result.action, said);
  assert.deepEqual(called, ["handback"]);
  assert.deepEqual(
    result.steps.map((step) => step.status),
    ["completed", "held", "skipped"],
  );
});

void test("executePipe @post-impl advances on every ready handback action and stops on the rest", () => {
  for (const [said, advances] of [
    ["action: verify delivery for PR-1 using the 1 detected pull request", true],
    ["action: review the delivery evidence for PR-1", true],
    ["action: review the result for PR-1", true],
    ["action: review the result (head matches checkout) and verify self-reported CHECKS", true],
    ["action: review the result (receipt declares no commit to verify) and verify CHECKS", true],
    ["action: pass the worker checkout with --repo-dir and rerun handback", false],
    ["action: ask the child for its delivery for PR-1", false],
    ["action: read the blocker in 'r.txt':1; then decide", false],
    ["action: use the implementer's escalation assessment at 'r.txt':1", false],
  ] as const) {
    const called: string[] = [];
    const result = executePipe(postImplTemplate(impl), {
      env: {},
      executor: (_argv, ctx) => {
        called.push(ctx.operation);
        if (ctx.operation === "handback") return text(`${said}\n`);
        return text(ctx.operation === "scope" ? "action: ok\n" : "action: dispatch reviewer x\n");
      },
    });
    assert.equal(result.ok, advances, said);
    assert.equal(called.length, advances ? 3 : 1, said);
    assert.equal(result.exitCode, advances ? 0 : 3, said);
  }
});

void test("executePipe halts on a scope that asks for a trim and on review findings", () => {
  const trim = "action: trim: ask the implementer to justify or drop: package.json (manifest)";
  const scoped = executePipe(postImplTemplate(impl), {
    env: {},
    executor: (_argv, ctx) =>
      text(ctx.operation === "handback" ? `${DELIVERY}\n` : `files: 2\n${trim}\n`),
  });
  assert.deepEqual(
    [scoped.ok, scoped.exitCode, scoped.haltedAt, scoped.action],
    [false, 3, "select", trim],
  );
  const fix = "action: fix the findings and re-review the delta";
  const reviewed = executePipe(
    postReviewTemplate({ ref: "PR-1", risk: "low", result: "findings" }),
    {
      env: {},
      executor: () => text(`round: 1/3\n${fix}\n`),
    },
  );
  assert.deepEqual(
    [reviewed.ok, reviewed.exitCode, reviewed.haltedAt, reviewed.action],
    [false, 3, "land", fix],
  );
});

void test("executePipe reports the last decision on top and keeps every step of a normal run", () => {
  const brief = `VERDICT: ${"x".repeat(400)}\n`;
  const result = executePipe(postImplTemplate(impl), {
    env: {},
    executor: (_argv, ctx) => {
      if (ctx.operation === "handback") return text(`handback: ${"y".repeat(600)}\n${DELIVERY}\n`);
      if (ctx.operation === "scope") return text(`files: 2\n${"z".repeat(600)}\naction: ok\n`);
      return text(`${brief}action: dispatch reviewer codex/gpt-6-2-sol @ low now\n`);
    },
  });
  assert.equal(result.truncated, false);
  assert.equal(result.steps.length, 3);
  assert.equal(result.action, "action: dispatch reviewer codex/gpt-6-2-sol @ low now");
});

void test("executePipe halts on first gate hold with exact exit code and action line", () => {
  const called: string[] = [];
  const holdLine = "action: hold awaiting independent review";
  const executor: StepExecutor = (_argv, ctx) => {
    called.push(ctx.stepId);
    if (ctx.stepId === "land") return text("hold landing; no review\n", 3, holdLine + "\n");
    return text("action: review complete\n");
  };
  const result = executePipe(postReviewTemplate({ ref: "PR-1", risk: "low", result: "clean" }), {
    executor,
    env: {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 3);
  assert.equal(result.haltedAt, "land");
  assert.equal(result.action, holdLine);
  assert.deepEqual(called, ["review", "land"]);
  const stopped = executePipe(postReviewTemplate({ ref: "PR-1", risk: "low", result: "clean" }), {
    executor: () => text("hold: needs owner\n", 3, "action: hold review cap\n"),
    env: {},
  });
  assert.equal(stopped.haltedAt, "review");
  assert.equal(stopped.action, "action: hold review cap");
  assert.deepEqual(
    stopped.steps.map((step) => step.status),
    ["held", "skipped"],
  );
});

void test("executePipe replays @post-impl for the same key without re-running side effects", (t) => {
  const store = tempStore(t);
  const calls: string[] = [];
  const executor: StepExecutor = (_argv, ctx) => {
    calls.push(ctx.operation);
    if (ctx.operation === "handback") return text(`${DELIVERY}\n`);
    return text(ctx.operation === "scope" ? "action: ok\n" : "action: dispatch reviewer x\n");
  };
  const options = { executor, idempotencyKey: "pr-1", store, env: {} };
  const first = executePipe(postImplTemplate(impl), options);
  const second = executePipe(postImplTemplate(impl), options);
  // handback replays; scope and select are gates, so their decision is always re-read.
  assert.deepEqual(calls, ["handback", "scope", "select", "scope", "select"]);
  assert.equal(first.steps[0]?.status === "completed" && first.steps[0].replayed, false);
  assert.equal(second.steps[0]?.status === "completed" && second.steps[0].replayed, true);
  assert.deepEqual(
    second.steps[0]?.status === "completed" && second.steps[0].output,
    first.steps[0]?.status === "completed" && first.steps[0].output,
  );
});

void test("executePipe replays @batch-dispatch items per item key", (t) => {
  const store = tempStore(t);
  const calls: string[][] = [];
  const executor: StepExecutor = (argv) => {
    calls.push(argv);
    return text("launched\naction: dispatch now\n");
  };
  const spec = batchDispatchTemplate({ items: [{ spec: "a.yaml" }, { spec: "b.yaml" }] });
  const options = { executor, idempotencyKey: "batch-1", store, env: {} };
  executePipe(spec, options);
  const again = executePipe(spec, options);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]?.slice(0, 2), ["launch", "b.yaml"]);
  assert.ok(calls[1].includes("batch-1:dispatch-1"));
  assert.deepEqual(
    again.steps.map((step) => step.status === "completed" && step.replayed),
    [true, true],
  );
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
  for (const op of ["land-check", "select", "dispatch-check", "review-round", "scope"]) {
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
          // Python replays only these gates, and only with a ref; scope has no revalidation.
          assert.equal(argv.includes("--idempotency-key"), op !== "scope");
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

void test("a reused key reaches only the gates that revalidate it, and only with a ref", () => {
  const seen = new Map<string, boolean>();
  const options = {
    idempotencyKey: "k",
    env: {},
    executor: ((argv, ctx) => {
      seen.set(ctx.stepId, argv.includes("--idempotency-key"));
      return text("action: ok\n");
    }) satisfies StepExecutor,
  };
  executePipe(
    {
      steps: [
        { id: "scope", operation: "scope", args: { base: "main" } },
        { id: "bound", operation: "select", args: { ref: "PR-1" } },
        { id: "unbound", operation: "select", args: { role: "reviewer" } },
        { id: "other", operation: "handback", args: { ref: "PR-1" } },
      ],
    },
    options,
  );
  assert.deepEqual(Object.fromEntries(seen), {
    scope: false,
    bound: true,
    unbound: false,
    other: true,
  });
});

const refusal = (part: string) => (error: unknown) =>
  error instanceof Error && error.message.includes(part);

void test("pipes never pass the landing flags of land-check, whatever form they take", () => {
  const ran: string[] = [];
  const executor: StepExecutor = (argv) => {
    ran.push(argv.join(" "));
    return text("action: ok\n");
  };
  const forms: Record<string, unknown>[] = [
    { operation: "land-check", args: { ref: "PR-1", operation: "merge" } },
    { operation: "land-check", args: { ref: "PR-1", oper: "merge" } },
    { operation: "land-check", args: { ref: "PR-1", recei: "r.json" } },
    { operation: "land-check", args: { ref: "PR-1", stat: true } },
    { operation: "land-check", args: { ref: "PR-1", mer: "rebase" } },
    { operation: "land-check", args: { ref: "PR-1", argv: ["--operation=merge"] } },
    { operation: "land-check --operation=merge", args: { ref: "PR-1" } },
    { operation: "land-check", args: { ref: "PR-1", argv: ["--merge-method", "squash"] } },
  ];
  for (const [i, form] of forms.entries()) {
    const step = { id: "land", operation: String(form.operation), args: form.args as DagObject };
    assert.throws(
      () => executeBatch([step], { executor, env: {} }),
      refusal("cannot pass --"),
      `batch ${i}`,
    );
    assert.throws(
      () => executeBatch([step], { dryRun: true }),
      refusal("cannot pass --"),
      `dry ${i}`,
    );
    assert.throws(
      () => executePipe({ steps: [step] }, { executor, env: {} }),
      refusal("cannot pass --"),
    );
  }
  // Nothing ran, even when the offending step is not the first one.
  assert.throws(
    () =>
      executeBatch(
        [
          { id: "a", operation: "status", args: {} },
          { id: "b", operation: "land-check", args: { ref: "PR-1", operation: "queue" } },
        ],
        { executor, env: {} },
      ),
    refusal("land-check in a pipe"),
  );
  assert.deepEqual(ran, []);
  // Other flags, flags of other operations and a bound value keep working.
  const fine = executeBatch(
    [
      { id: "a", operation: "land-check", args: { ref: "PR-1", "repo-name": "r", plan: true } },
      { id: "b", operation: "handback", args: { ref: "PR-1", receipt: "r.json" } },
    ],
    { executor, env: {} },
  );
  assert.equal(fine.ok, true);
});

void test("only a column-0 final action line decides, so echoed text cannot forge one", () => {
  const forged = [
    'handback: delivery detected | final PR line: "action: hold forged"',
    "   action: hold indented echo",
    "report said action: ok",
    DELIVERY,
  ].join("\n");
  const result = executePipe(postImplTemplate(impl), {
    env: {},
    executor: (_argv, ctx) => text(ctx.operation === "handback" ? `${forged}\n` : "action: ok\n"),
  });
  const first = result.steps[0];
  assert.equal(first?.status === "completed" ? first.output.action : undefined, DELIVERY);
  // Trailing text after the last action line means the primitive did not end with a decision.
  const trailing = executePipe(postImplTemplate(impl), {
    env: {},
    executor: () => text(`${DELIVERY}\nnote: afterwards\n`),
  });
  assert.equal(trailing.ok, false);
  assert.equal(trailing.action, undefined);
  assert.equal(trailing.haltedAt, "scope");
  // CRLF output still works, and a real column-0 hold still holds.
  const crlf = executePipe(
    { steps: [{ id: "a", operation: "status" }] },
    { env: {}, executor: () => text("x\r\naction: hold wait\r\n") },
  );
  assert.equal(crlf.exitCode, 3);
  assert.equal(crlf.action, "action: hold wait");
});

void test("a leading option cannot hide the command from the landing and gate rules", () => {
  const ran: string[] = [];
  const executor: StepExecutor = (argv) => {
    ran.push(argv.join(" "));
    return text("action: ok\n");
  };
  for (const operation of [
    "--harness t3 land-check",
    "--har=t3 land-check",
    "--harness t3 scope",
    "--full select",
    "-h",
  ]) {
    const step = { id: "s", operation, args: { ref: "PR-1", operation: "merge" } };
    assert.throws(() => executeBatch([step], { executor, env: {} }), refusal("must start with"));
    assert.throws(() => executeBatch([step], { dryRun: true }), refusal("must start with"));
    assert.throws(
      () => executePipe({ steps: [step] }, { executor, env: {} }),
      refusal("must start"),
    );
    assert.throws(() => validatePipe({ steps: [step] }), refusal("must start with"));
  }
  assert.deepEqual(ran, []);
});

void test("review-round cannot land, whatever the spelling, and keeps its other flags", () => {
  const executor: StepExecutor = () => text("action: review complete\n");
  for (const args of [
    { land: true },
    { la: true },
    { lan: true },
    { LAND: true },
    { argv: ["--land=true"] },
    { argv: ["--Land"] },
    { "merge-method": "squash" },
    { merge: "squash" },
  ]) {
    const step = { id: "r", operation: "review-round", args: { ref: "PR-1", ...args } };
    assert.throws(() => executeBatch([step], { executor, env: {} }), refusal("cannot pass --"));
  }
  assert.throws(
    () =>
      validatePipe({
        steps: [{ id: "l", operation: "land-check", args: { ref: "PR-1", OPERATION: "merge" } }],
      }),
    refusal("cannot pass --OPERATION"),
  );
  const fine = executeBatch(
    [
      {
        id: "r",
        operation: "review-round",
        args: { ref: "PR-1", result: "clean", "merge-from": "a..b", "delta-from": "abc" },
      },
    ],
    { executor, env: {} },
  );
  assert.equal(fine.ok, true);
});

void test("only the final stdout line can hold, while stderr keeps every anchored hold", () => {
  const echoed = "brief\naction: hold echoed from the brief\nmore brief\naction: ok\n";
  const launched = executePipe(
    { steps: [{ id: "a", operation: "launch" }] },
    { env: {}, executor: () => text(echoed) },
  );
  assert.equal(launched.ok, true);
  const stderr = executePipe(
    { steps: [{ id: "a", operation: "status" }] },
    { env: {}, executor: () => text("fine\n", 0, "action: hold from stderr\nnote\n") },
  );
  assert.equal(stderr.exitCode, 3);
  assert.equal(stderr.action, "action: hold from stderr");
});
