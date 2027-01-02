import assert from "node:assert/strict";
import { test } from "node:test";

import { job, OOM, RED } from "./coordinator-harness.process.test.ts";
import { parseCommand } from "./coordinator.ts";
import { finalizeFailedBatch } from "./judge.ts";
import { DONE, liveFixture } from "./live-harness.process.test.ts";
import { finalizeLiveCycle } from "./live.ts";

const redFlags = Object.entries(RED).map(([suite, result]) => `--${suite}=${result}`);

function runHook(
  f: ReturnType<typeof liveFixture>,
  batchId: string,
  candidateSha: string,
  extra: readonly string[],
) {
  const argv = [
    "finalize",
    "--mode=live",
    `--batch-id=${batchId}`,
    `--candidate-sha=${candidateSha}`,
    ...extra,
  ];
  const input = parseCommand(argv, 10, "1", "live");
  return finalizeFailedBatch(f.wal(), input, "land/batch-", f.deps, (verdict) =>
    finalizeLiveCycle(f.deps, input, verdict),
  );
}

void test("early hooks bisect once on defects and defer to certify-and-land on infra failure", async (t) => {
  // 1. Genuine candidate failure: first hook bisects and cancels; second hook and finalizer no-op.
  const defect = liveFixture(t);
  defect.open(1);
  defect.open(2);
  await defect.plan(10);
  const { batchId: id1, candidateSha: sha1 } = defect.active();
  defect.fail(job({ name: "typescript / check" }), job({ name: "validate / check" }));
  const first = await runHook(defect, id1, sha1, ["--failed-suite=typescript"]);
  assert.equal(first.cancel, true);
  assert.equal(first.handled, true);
  const dispatched = defect.dispatches.length;
  assert.ok(dispatched > 0);
  assert.equal(defect.wal()?.batchId, null);
  const second = await runHook(defect, id1, sha1, ["--failed-suite=validate"]);
  assert.equal(second.cancel, false);
  assert.equal(second.handled, true);
  const final = await runHook(defect, id1, sha1, redFlags);
  assert.equal(final.cancel, false);
  assert.equal(final.handled, true);
  assert.match(final.lines.join("\n"), /no longer active/u);
  assert.equal(defect.dispatches.length, dispatched);

  // 2. Transient infra failure (exit 137): hook leaves WAL untouched; certify-and-land retries.
  const infra = liveFixture(t);
  infra.open(1);
  infra.open(2);
  await infra.plan(10);
  const { batchId: id2, candidateSha: sha2 } = infra.active();
  infra.fail(OOM);
  const hook = await runHook(infra, id2, sha2, ["--failed-suite=typescript"]);
  assert.equal(hook.cancel, false);
  assert.equal(hook.handled, false);
  assert.match(hook.lines.join("\n"), /deferring to the final judge/u);
  assert.equal(infra.active().infraRetries, 0);
  assert.equal(infra.active().notBeforeMs, undefined);
  assert.equal(infra.dispatches.length, 0);
  const retry = await runHook(infra, id2, sha2, redFlags);
  assert.equal(retry.cancel, false);
  assert.equal(retry.handled, true);
  assert.equal(infra.active().infraRetries, 1);
  assert.equal(infra.dispatches.length, 1);
});

void test("early typescript-unit hook judges fast-gate defects immediately and cancels running shards", async (t) => {
  const f = liveFixture(t);
  f.open(1, { file: "engine/src/clean.ts" });
  f.open(2, { file: "engine/src/round-scope.ts" });
  await f.plan(10);
  const { batchId, candidateSha } = f.active();
  const annotation = {
    path: "engine/src/round-scope.ts",
    annotation_level: "failure",
    message: "Function complexity 21 exceeds max 20",
  };
  f.fail(
    job({
      id: 42,
      name: "typescript-unit / ts-unit-and-gates",
      steps: [{ name: "Run fast gates", conclusion: "failure" }],
      annotations: [annotation],
    }),
  );
  const outcome = await runHook(f, batchId, candidateSha, ["--failed-suite=typescript-unit"]);
  assert.deepEqual([outcome.cancel, outcome.handled, f.wal()?.batchId], [true, true, null]);
  assert.match(outcome.lines.join("\n"), /typescript-unit \/ ts-unit-and-gates: Run fast gates/u);
  assert.match(outcome.lines.join("\n"), /bisect attribution: suspect #2/u);
  assert.equal(f.dispatches.length, 2);

  const oom = liveFixture(t);
  oom.open(1);
  oom.open(2);
  await oom.plan(10);
  const { batchId: oomId, candidateSha: oomSha } = oom.active();
  oom.fail(job({ ...OOM, name: "typescript-unit / ts-unit-and-gates" }));
  const deferred = await runHook(oom, oomId, oomSha, ["--failed-suite=typescript-unit"]);
  assert.deepEqual([deferred.cancel, deferred.handled], [false, false]);
  assert.match(deferred.lines.join("\n"), /deferring to the final judge/u);
});

void test("certify-and-land lands legacy 3-suite invocations and fails closed on explicit non-success --typescript-unit", async (t) => {
  const legacy = liveFixture(t);
  legacy.open(1);
  await legacy.plan(10);
  const { batchId, candidateSha } = legacy.active();
  const base = [
    "finalize",
    "--mode=live",
    `--batch-id=${batchId}`,
    `--candidate-sha=${candidateSha}`,
    "--validate=success",
    "--typescript=success",
    "--native-engine=success",
  ];
  const legacyInput = parseCommand(base, 10, "1", "live");
  const landed = await finalizeLiveCycle(legacy.deps, legacyInput);
  assert.match(landed.join("\n"), /^LANDED/mu);

  for (const bad of ["skipped", "cancelled"]) {
    const blocked = liveFixture(t);
    blocked.open(1);
    await blocked.plan(10);
    const active = blocked.active();
    const input = parseCommand(
      [
        "finalize",
        "--mode=live",
        `--batch-id=${active.batchId}`,
        `--candidate-sha=${active.candidateSha}`,
        "--validate=success",
        `--typescript-unit=${bad}`,
        "--typescript=success",
        "--native-engine=success",
      ],
      10,
      "1",
      "live",
    );
    const log = await finalizeLiveCycle(blocked.deps, input);
    assert.doesNotMatch(log.join("\n"), /^LANDED/mu);
    assert.equal(blocked.active().batchId, active.batchId);
  }
});

void test("early hook skips run cancellation when no sibling suite is active while still marking handled", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  const { batchId, candidateSha } = f.active();
  f.fail(job({ name: "typescript / check" }));
  f.deps.actions.hasActiveSiblings = () => Promise.resolve(false);
  const outcome = await runHook(f, batchId, candidateSha, ["--failed-suite=typescript"]);
  assert.equal(outcome.cancel, false);
  assert.equal(outcome.handled, true);
  assert.equal(f.wal()?.batchId, null);
  assert.ok(f.dispatches.length > 0);
});

void test("early hook reads badJobs once so a flaking second read cannot pair RETRY with cancel", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  const { batchId, candidateSha } = f.active();
  let reads = 0;
  f.deps.actions.badJobs = () => {
    reads++;
    return Promise.resolve(reads === 1 ? [job({ name: "typescript / check" })] : [OOM]);
  };
  const outcome = await runHook(f, batchId, candidateSha, ["--failed-suite=typescript"]);
  assert.equal(reads, 1);
  assert.equal(outcome.cancel, true);
  assert.equal(f.wal()?.batchId, null);
  assert.ok(f.dispatches.length > 0);
  assert.doesNotMatch(outcome.lines.join("\n"), /RETRY|BACKOFF/u);
});

void test("discards a cancelled batch whose exact heads are no longer queued", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  f.open(3);
  await f.plan(10);
  f.store({ infraRetries: 1 });
  f.edit(1, { labels: [] });
  f.edit(2, { state: "CLOSED" });
  f.edit(3, { headSha: "f".repeat(40) });
  f.open(4);
  f.runs.set(10, { ...DONE, conclusion: "cancelled" });
  assert.equal((await f.plan(11)).outputs["batch_id"], "b11");
  assert.deepEqual(
    f.active().pulls.map(({ number }) => number),
    [4],
  );
  assert.equal(f.events().filter((event) => event.startsWith("rerun ")).length, 0);
});

void test("requests cancellation of an empty batch but keeps it until the run has stopped", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.edit(1, { labels: [] });
  f.store({ infraRetries: 1, notBeforeMs: f.deps.now() + 300_000 });
  f.runs.set(10, { status: "in_progress", run_attempt: 2 });
  const main = f.tip();
  assert.deepEqual((await f.plan(11)).outputs, { has_batch: "false" });
  assert.deepEqual(
    f.events().filter((event) => event.startsWith("cancel ")),
    ["cancel 10"],
  );
  assert.equal(f.active().batchId, "b10");
  assert.ok(f.refs().includes("land/batch-b10"));
  f.advance(300_000);
  f.runs.set(10, { ...DONE, run_attempt: 2, conclusion: "cancelled" });
  assert.deepEqual((await f.plan(12)).outputs, { has_batch: "false" });
  assert.equal(f.wal()?.batchId, null);
  assert.ok(!f.refs().includes("land/batch-b10"));
  assert.equal(f.tip(), main);
});

void test("holds a withdrawn batch until its armed backoff ends, so its timer stays current", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.store({ infraRetries: 1, notBeforeMs: f.deps.now() + 300_000 });
  f.edit(1, { labels: [] });
  f.open(2);
  f.runs.set(10, { ...DONE, conclusion: "cancelled" });
  assert.match((await f.plan(11)).lines.join(), /is backing off/u);
  assert.equal(f.active().batchId, "b10");
  f.advance(300_000);
  assert.equal((await f.plan(12)).outputs["batch_id"], "b12");
});

void test("decides the backoff when the turn starts, not after the queue read", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.store({ infraRetries: 1, notBeforeMs: f.deps.now() + 100 });
  f.edit(1, { labels: [] });
  f.runs.set(10, { ...DONE, conclusion: "cancelled" });
  const { openPulls } = f.deps.github;
  f.deps.github.openPulls = () => {
    f.advance(200);
    return openPulls();
  };
  assert.match((await f.plan(11)).lines.join(), /is backing off/u);
  assert.equal(f.active().batchId, "b10");
});

void test("keeps retrying a batch while any member is still queued", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  f.edit(1, { labels: [] });
  f.fail(OOM);
  assert.match(await f.finalize(10, RED), /^RETRY/u);
  f.runs.set(10, { ...DONE, conclusion: "failure" });
  assert.match((await f.plan(11)).lines.join(), /rerun its failed jobs/u);
  assert.equal(f.events().filter((event) => event.startsWith("cancel ")).length, 0);
});

void test("a withdrawn batch bypasses backoff even if its final judge runs", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.store({ infraRetries: 1 });
  f.edit(1, { labels: [] });
  f.fail(OOM);
  assert.match(await f.finalize(10, RED, { runAttempt: 2 }), /^REPLAN/u);
  assert.equal(f.active().notBeforeMs, undefined);
  assert.equal(f.dispatches[0]?.batchId, "n10-2");
  f.runs.set(10, { ...DONE, run_attempt: 2, conclusion: "cancelled" });
  await f.plan(11);
  assert.equal(f.wal()?.batchId, null);
});

void test("a failed queue snapshot leaves the held batch and candidate intact", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.store({ infraRetries: 1, notBeforeMs: f.deps.now() + 300_000 });
  f.runs.set(10, { status: "in_progress", run_attempt: 1 });
  const held = f.wal();
  const refs = f.refs();
  f.forget();
  f.failures.set("openPulls", new Error("queue read failed"));
  await assert.rejects(f.plan(11), /queue read failed/u);
  assert.deepEqual(f.wal(), held);
  assert.deepEqual(f.refs(), refs);
  assert.deepEqual(
    f.events().filter((event) => /^(?:cancel|rerun|git push) /u.test(event)),
    [],
  );
});

void test("hands a live backoff to a detached timer for the current lane", async (t) => {
  const f = liveFixture(t);
  f.deps.backoffWake = true;
  f.open(1);
  await f.plan(10);
  f.store({ infraRetries: 1 });
  f.fail(OOM);
  assert.match(await f.finalize(10, RED, { runAttempt: 2, lane: 1 }), /^BACKOFF/u);
  assert.equal(f.active().notBeforeMs, f.deps.now() + 300_000);
  assert.deepEqual(f.dispatches, [
    {
      batchId: "w10-2",
      inputs: { batch_id: "w10-2", backoff_wake: "true", lane: "1" },
    },
  ]);
});
