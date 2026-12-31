import assert from "node:assert/strict";
import { test } from "node:test";

import { liveFixture } from "./live-harness.process.test.ts";

void test("a red main batches only urgent pulls, ejects nothing and resumes", async (t) => {
  const f = liveFixture(t);
  const publication = (id: number, conclusion: string) => ({
    id,
    displayTitle: "t",
    status: "completed",
    conclusion,
    event: "push",
    createdAt: "2026-12-31T00:00:00Z",
    runStartedAt: null,
    updatedAt: "2026-12-31T00:00:00Z",
  });
  f.publications.push(publication(1, "failure"));
  f.open(1);
  f.open(2, { unresolvedThreadCount: 1 });
  const held = await f.plan(10);
  assert.equal(held.outputs["has_batch"], "false");
  assert.match(held.lines.join("\n"), /main is red: the engine build failed .*--urgent/u);
  assert.deepEqual(f.labelled(), [1, 2]);
  assert.deepEqual(f.comments, []);
  f.open(3, { labels: ["land-urgent"] });
  f.open(4, { labels: ["land-urgent"], unresolvedThreadCount: 1 });
  await f.plan(11);
  assert.deepEqual(
    f.active().pulls.map(({ number }) => number),
    [3],
  );
  // A broken urgent pull is still ejected with its reason; the held one is left alone.
  assert.equal(f.comments.length, 1);
  assert.deepEqual(f.labelled(), [1, 2, 3]);
  await f.finalize(11);
  f.publications.unshift(publication(2, "success"));
  await f.plan(12);
  assert.deepEqual(
    f.active().pulls.map(({ number }) => number),
    [1],
  );
});
