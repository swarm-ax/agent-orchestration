import assert from "node:assert/strict";
import { test } from "node:test";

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
