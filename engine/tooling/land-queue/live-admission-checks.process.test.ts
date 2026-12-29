import assert from "node:assert/strict";
import { test } from "node:test";

import { job, RED } from "./coordinator-harness.process.test.ts";
import { liveFixture } from "./live-harness.process.test.ts";

void test("live planning admits green checks and safely holds or ejects other pulls", async (t) => {
  const f = liveFixture(t);
  const green = f.open(1);
  const failed = f.open(2);
  const pending = f.open(3);
  const unavailable = f.open(4);
  const read = f.deps.github.checkRunsRest;
  f.deps.github.checkRunsRest = async (head) => {
    if (head === unavailable.headSha) throw new Error("transient");
    const checks = await read(head);
    const first = checks[0];
    assert.ok(first);
    if (head === failed.headSha) checks[0] = { ...first, conclusion: "neutral" };
    if (head === pending.headSha) checks[0] = { ...first, status: "queued", conclusion: null };
    return checks;
  };
  const plan = await f.plan(100);
  assert.equal(plan.outputs["has_batch"], "true");
  assert.deepEqual(
    f.active().pulls.map(({ number }) => number),
    [green.number],
  );
  assert.deepEqual(f.labelled(), [green.number, pending.number, unavailable.number]);
  assert.match(f.comments[0]?.body ?? "", /pr-checks-failed.*neutral/u);
  assert.match(plan.lines.join("\n"), /checks unavailable/u);
});

void test("review gate ejects immediately even when required PR checks are pending", async (t) => {
  const flag = "LAND_QUEUE_REQUIRE_REVIEW_GATE";
  const previous = process.env[flag];
  t.after(() => {
    if (previous === undefined) delete process.env[flag];
    else process.env[flag] = previous;
  });
  process.env[flag] = "true";
  const f = liveFixture(t);
  f.open(1);
  f.deps.github.statusesRest = () => Promise.resolve([]);
  const readChecks = t.mock.fn(() =>
    Promise.resolve([
      {
        id: 1,
        name: "validate",
        status: "queued",
        conclusion: null,
        startedAt: null,
        completedAt: null,
        htmlUrl: null,
      },
    ]),
  );
  f.deps.github.checkRunsRest = readChecks;
  const plan = await f.plan(200);
  assert.equal(plan.outputs["has_batch"], "false");
  assert.deepEqual(f.labelled(), []);
  assert.equal(readChecks.mock.callCount(), 0);
  assert.match(f.comments[0]?.body ?? "", /ao\/review-gate/u);
});

void test("bisect probes skip PR check reads so transient reruns do not invalidate them", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(300);
  f.fail(job());
  await f.finalize(300, RED);
  const readChecks = t.mock.fn(() => Promise.reject(new Error("should not read checks on probe")));
  f.deps.github.checkRunsRest = readChecks;
  const probe = await f.probe(301, 0);
  assert.deepEqual(probe.prNumbers, [1]);
  assert.equal(readChecks.mock.callCount(), 0);
});
