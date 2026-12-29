import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { liveFixture } from "./live-harness.process.test.ts";

const flag = "LAND_QUEUE_REQUIRE_REVIEW_GATE";
function fixture(t: TestContext, value: string | null = "true") {
  const previous = process.env[flag];
  t.after(() => {
    if (previous === undefined) delete process.env[flag];
    else process.env[flag] = previous;
  });
  if (value === null) delete process.env[flag];
  else process.env[flag] = value;
  return liveFixture(t);
}

function status(pr: number, base: string, mode = "review") {
  return {
    context: "ao/review-gate",
    state: "success",
    description: `v1 pr=#${pr} mode=${mode} risk=l rounds=0 xfam=0 base=${base.slice(0, 12)}`,
  };
}

for (const value of [null, "false", "TRUE"]) {
  void test(`review gate ${value}: no status read or ejection`, async (t) => {
    const f = fixture(t, value);
    f.open(1);
    const read = t.mock.fn(() => Promise.resolve([]));
    f.deps.github.statusesRest = read;
    assert.equal((await f.plan(1)).outputs["has_batch"], "true");
    assert.equal(read.mock.callCount(), 0);
    assert.deepEqual(f.labelled(), [1]);
  });
}

void test("manual labels, invalid bindings and superseded successes get exact recovery commands", async (t) => {
  const f = fixture(t);
  const base = f.tip();
  const rows = [
    [],
    [status(999, base)],
    [status(3, "000000000000")],
    [{ ...status(4, base), state: "failure" }],
    [{ ...status(5, base), state: "pending" }, status(5, base)],
    [{ ...status(6, base), context: "ci" }],
    [{ ...status(7, base), description: "v2" }],
  ];
  const byHead = new Map(rows.map((sample, i) => [f.open(i + 1).headSha, sample]));
  f.open(8, { body: "" });
  f.deps.github.statusesRest = (sha) => Promise.resolve(byHead.get(sha) ?? []);
  assert.equal((await f.plan(1)).outputs["has_batch"], "false");
  assert.deepEqual(f.labelled(), []);
  assert.equal(f.comments.length, 8);
  for (const { number, headSha } of f.pulls) {
    const comment = f.comments.find(({ pr }) => pr === number);
    assert.ok(comment);
    assert.match(comment.body, number === 8 ? /invalid-land-head/u : /ao\/review-gate/u);
    assert.ok(
      comment.body
        .split("\n")
        .includes(
          `action: node engine/tooling/land-queue/cli.ts enqueue ${number} --head ${headSha}`,
        ),
    );
  }
});

void test("review uses the merge base with main or the queued parent, never the latest main tip", async (t) => {
  const f = fixture(t);
  const base = f.tip();
  const parent = f.open(1);
  const child = f.open(2, { baseRef: parent.headRef });
  const stale = f.open(3, { baseRef: parent.headRef });
  f.moveMain();
  const byHead = new Map([
    [parent.headSha, status(1, base)],
    [child.headSha, status(2, parent.headSha)],
    [stale.headSha, status(3, base)],
  ]);
  f.deps.github.statusesRest = (sha) => Promise.resolve([byHead.get(sha) ?? {}]);
  await f.plan(1);
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [1, 2],
  );
  assert.deepEqual(f.labelled(), [1, 2]);
  assert.match(f.comments[0]?.body ?? "", /merge base changed/u);
});

void test("release admission checks every path against the enqueue allowlist", async (t) => {
  const f = fixture(t);
  const base = f.tip();
  const files = [
    "changes/release.md",
    "engine/src/code.ts",
    ".github/workflows/x.yml",
    " changes/x.md",
  ];
  const byHead = new Map(files.map((file, i) => [f.open(i + 1, { file }).headSha, i + 1]));
  f.deps.github.statusesRest = (sha) =>
    Promise.resolve([status(byHead.get(sha) ?? 0, base, "release")]);
  await f.plan(1);
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [1],
  );
  assert.deepEqual(f.labelled(), [1]);
  assert.equal(f.comments.length, 3);
});

void test("a failed REST read defers the stack while independent work proceeds", async (t) => {
  const f = fixture(t);
  const base = f.tip();
  const parent = f.open(1);
  const child = f.open(2, { baseRef: parent.headRef });
  f.open(3);
  f.deps.github.statusesRest = (sha) => {
    if (sha === parent.headSha) return Promise.reject(new Error("network timeout"));
    return Promise.resolve([sha === child.headSha ? status(2, parent.headSha) : status(3, base)]);
  };
  const plan = await f.plan(1);
  assert.match(plan.lines.join("\n"), /#1 .*status read failed/u);
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [3],
  );
  assert.deepEqual(f.labelled(), [1, 2, 3]);
  assert.deepEqual(f.comments, []);
});
