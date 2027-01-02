import assert from "node:assert/strict";
import { test } from "node:test";

import { job, RED } from "./coordinator-harness.process.test.ts";
import { GitHubError } from "./github.ts";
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
  assert.match(plan.lines.join("\n"), /checks unavailable \(transient\)/u);
});

void test("live planning ejects permanent 4xx check reads, waits on 503, and fails loud on 403", async (t) => {
  const f = liveFixture(t);
  const green = f.open(1);
  const missing = f.open(2);
  const unprocessable = f.open(3);
  const outage = f.open(4);
  const read = f.deps.github.checkRunsRest;
  f.deps.github.checkRunsRest = async (head) => {
    if (head === missing.headSha) throw new GitHubError(404, "Not Found [evil](https://evil.test)");
    if (head === unprocessable.headSha) throw new GitHubError(422, "No commit found for SHA");
    if (head === outage.headSha) throw new GitHubError(503, "Service Unavailable");
    return read(head);
  };
  const plan = await f.plan(101);
  assert.equal(plan.outputs["has_batch"], "true");
  assert.deepEqual(
    f.active().pulls.map(({ number }) => number),
    [green.number],
  );
  assert.deepEqual(f.labelled(), [green.number, outage.number]);
  const missingBody = f.comments.find(({ pr }) => pr === missing.number)?.body ?? "";
  assert.match(missingBody, /\(HTTP 404\)/u);
  assert.doesNotMatch(missingBody, /evil\.test|Not Found/u);
  const unprocessableBody = f.comments.find(({ pr }) => pr === unprocessable.number)?.body ?? "";
  assert.match(unprocessableBody, /\(HTTP 422\)/u);
  assert.doesNotMatch(unprocessableBody, /No commit found/u);
  assert.match(plan.lines.join("\n"), /checks unavailable \(HTTP 503: Service Unavailable\)/u);

  const g = liveFixture(t);
  const first = g.open(1);
  g.open(2);
  g.deps.github.checkRunsRest = () =>
    Promise.reject(new GitHubError(403, "Resource not accessible by integration"));
  await assert.rejects(
    g.plan(102),
    (caught: unknown) =>
      caught instanceof GitHubError &&
      caught.status === 403 &&
      /HTTP 403: Resource not accessible by integration/u.test(caught.message) &&
      /checks: read/u.test(caught.message),
  );
  assert.deepEqual(g.labelled(), [first.number, 2]);
  assert.deepEqual(g.comments, []);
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
