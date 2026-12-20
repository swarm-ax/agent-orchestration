import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";

import { executeAutoHealFetch, planAutoHeal, runPipe } from "./entry.ts";
import type { DagSpec, FetchAction, PipeJournal, PipeJournalState, PipeOptions } from "./entry.ts";

const read = { id: "read", operation: "read", outputs: ["values"] };
const loop = {
  id: "loop",
  operation: "use",
  args: { value: "$item" },
  for_each: { items: "$read.values", maxIterations: 2 },
};
const assemble = { id: "assemble", operation: "assemble", args: { values: "$loop.items" } };
const spec: DagSpec = { steps: [assemble, loop, read] };

void test("pipe applies bindings, guards, topological order and loop bounds", async () => {
  const skipped = {
    id: "skip",
    operation: "skip",
    when: { op: "equals", value: "$read.values", operand: [] },
  } as const;
  const result = await runPipe(
    { steps: [...spec.steps, skipped] },
    {
      idempotencyKey: "dag",
      executeStep(step, args) {
        assert.notEqual(step.id, "skip");
        return step.id === "read" ? { values: [1, 2] } : args;
      },
    },
  );
  assert.deepEqual(result.steps, [
    { id: "read", status: "completed", output: { values: [1, 2] } },
    { id: "loop", status: "completed", output: { items: [{ value: 1 }, { value: 2 }] } },
    { id: "skip", status: "skipped", reason: "guard" },
    { id: "assemble", status: "completed", output: { values: [{ value: 1 }, { value: 2 }] } },
  ]);
  const overLimit = await runPipe(spec, {
    idempotencyKey: "over-limit",
    executeStep(step) {
      assert.equal(step.id, "read");
      return { values: [1, 2, 3] };
    },
  });
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.steps[1]?.status, "failed");
});

function diskRoundTrip(state: PipeJournalState): PipeJournalState {
  return JSON.parse(JSON.stringify(state)) as PipeJournalState;
}

void test("a fresh adapter resumes from an atomic serialized checkpoint", async () => {
  const snapshots = new Map<string, PipeJournalState>();
  const newJournal = (): PipeJournal => ({
    get: (key) => snapshots.get(key),
    save(key, state) {
      return Promise.resolve().then(() => {
        snapshots.set(key, diskRoundTrip(state));
      });
    },
  });
  const calls: string[] = [];
  let crash = true;
  const executeStep: PipeOptions["executeStep"] = (step, args, context) => {
    assert.equal(context.idempotencyKey, "resume");
    calls.push(`${step.id}:${context.iteration ?? ""}`);
    if (step.id === "loop") {
      assert.equal(snapshots.get("resume")?.checkpoints[0]?.[1].result.id, "read");
      if (crash && context.iteration === 1) throw new Error("interrupted");
    }
    return step.id === "read" ? { values: [1, 2] } : args;
  };
  const options = { idempotencyKey: "resume", executeStep };
  const first = await runPipe(spec, { ...options, journal: newJournal() });
  assert.equal(first.ok, false);
  crash = false;
  const resumed = await runPipe(spec, { ...options, journal: newJournal() });
  assert.equal(resumed.ok, true);
  assert.deepEqual(resumed.steps.at(-1), {
    id: "assemble",
    status: "completed",
    output: { values: [{ value: 1 }, { value: 2 }] },
  });
  assert.deepEqual(await runPipe(spec, { ...options, journal: newJournal() }), resumed);
  assert.deepEqual(calls, ["read:", "loop:0", "loop:1", "loop:1", "assemble:"]);
  await assert.rejects(runPipe({ steps: [read] }, { ...options, journal: newJournal() }), {
    message: "This journal key already belongs to a different pipe spec",
  });
});

void test("a failed checkpoint blocks later side effects and releases the key for retry", async () => {
  let snapshot: PipeJournalState | undefined;
  let fail = true;
  const journal: PipeJournal = {
    get: () => snapshot,
    save(_key, state) {
      if (fail) throw new Error("checkpoint write failed");
      snapshot = state;
    },
  };
  const calls: string[] = [];
  const options: PipeOptions = {
    journal,
    idempotencyKey: "write-error",
    executeStep(step, args) {
      calls.push(step.id);
      return step.id === "read" ? { values: [1] } : args;
    },
  };
  const first = runPipe(spec, options);
  await assert.rejects(runPipe(spec, options), { message: "This journal key is already running" });
  await assert.rejects(first, { message: "checkpoint write failed" });
  assert.deepEqual(calls, ["read"]);
  assert.equal(snapshot, undefined);
  fail = false;
  assert.equal((await runPipe(spec, options)).ok, true);
  assert.deepEqual(calls, ["read", "read", "loop", "assemble"]);
});

void test("projection is UTF-8 byte-bounded and surrogate-safe across budgets", async () => {
  const tasks = { steps: [read, { id: "huge", operation: "huge" }] };
  const executeStep: PipeOptions["executeStep"] = (step) => ({
    values: step.id === "read" ? "🍊\ud800" : "🍊\ud800".repeat(4096),
  });
  const result = await runPipe(tasks, { idempotencyKey: "bytes", executeStep });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 2048);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.steps, [{ id: "read", status: "completed", output: { values: "🍊�" } }]);
  const smaller = await runPipe(tasks, {
    idempotencyKey: "bytes",
    maxOutputBytes: 80,
    executeStep: () => assert.fail("completed steps ran again"),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(smaller)) <= 80);
  assert.equal(smaller.omitted, 2);
});

void test("fetch executes canonical commands and accumulates rejected and failed repairs", async () => {
  const shas = ["0123456", "abcdef0", "7654321"];
  const plan = planAutoHeal({ missingShas: [...shas, "not-a-sha"] });
  const [valid] = plan.healed;
  assert.ok(valid);
  const [git, fetch, tags, refmap, recurse, prune, pruneTags, origin] = valid.command;
  const prefix = [git, fetch, tags, refmap, recurse, prune, pruneTags, origin] as const;
  const injected: FetchAction = {
    sha: "--force",
    command: [...prefix, "--force"],
  };
  const nonFetch: FetchAction = {
    ...valid,
    command: ["git", "checkout", valid.sha] as unknown as FetchAction["command"],
  };
  const refUpdate: FetchAction = {
    ...valid,
    command: [...prefix, `${valid.sha}:HEAD`],
  };
  const calls: (readonly string[])[] = [];
  const result = await executeAutoHealFetch(
    { ...plan, healed: [injected, nonFetch, refUpdate, ...plan.healed] },
    (command) => {
      calls.push(command);
      if (command.at(-1) !== "7654321") throw new Error("missing on remote");
    },
  );
  assert.deepEqual(
    calls,
    plan.healed.map(({ command }) => [
      "git",
      "fetch",
      "--no-write-fetch-head",
      "--no-auto-maintenance",
      ...command.slice(2),
    ]),
  );
  assert.deepEqual(result.healed, ["7654321"]);
  assert.deepEqual(result.failed, ["--force", "0123456", "0123456", "0123456", "abcdef0"]);
  assert.deepEqual(
    result.repairs.map(({ target, reason }) => [target, reason]),
    [
      ["preflight", "invalid-sha"],
      ["--force", "unsafe-fetch"],
      ["0123456", "unsafe-fetch"],
      ["0123456", "unsafe-fetch"],
      ["0123456", "missing on remote"],
      ["abcdef0", "missing on remote"],
    ],
  );
});
