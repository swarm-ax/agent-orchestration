import assert from "node:assert/strict";
import { test } from "node:test";

import { job, OOM, RED } from "./coordinator-harness.process.test.ts";
import { parseCommand } from "./coordinator.ts";
import { finalizeFailedBatch } from "./judge.ts";
import { liveFixture } from "./live-harness.process.test.ts";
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
  const dispatched = defect.dispatches.length;
  assert.ok(dispatched > 0);
  assert.equal(defect.wal()?.batchId, null);
  const second = await runHook(defect, id1, sha1, ["--failed-suite=validate"]);
  assert.equal(second.cancel, false);
  const final = await runHook(defect, id1, sha1, redFlags);
  assert.equal(final.cancel, false);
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
  assert.match(hook.lines.join("\n"), /deferring to the final judge/u);
  assert.equal(infra.active().infraRetries, 0);
  assert.equal(infra.active().notBeforeMs, undefined);
  assert.equal(infra.dispatches.length, 0);
  const retry = await runHook(infra, id2, sha2, redFlags);
  assert.equal(retry.cancel, false);
  assert.equal(infra.active().infraRetries, 1);
  assert.equal(infra.dispatches.length, 1);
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
