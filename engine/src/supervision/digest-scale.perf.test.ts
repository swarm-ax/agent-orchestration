// The fleet exception digest at scale (#615 S3c, review F5): building it is linear in the rows, so
// `--full` over 8000 exceptions in 100 repositories stays well under a second.
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildDigest, type DigestRow } from "./entry.ts";

void test("F5: --full over 100 repos x 8000 rows builds in at most 1 s", () => {
  const rows: DigestRow[] = Array.from({ length: 8000 }, (_, index) => ({
    kind: index % 3 === 0 ? "failed" : "stalled",
    new: index % 2 === 0,
    repo: `org${index % 100}/repo-${index % 100}`,
    plan: `plan-${index}`,
    item: `I${index % 7}`,
    thread: `thread-${index}`,
    owner: `coordinator-${index % 14}`,
    since: null,
    n: index,
  }));
  const input = {
    day: "2026-12-21",
    generatedAt: "2026-12-21T10:00:00.000Z",
    cursor: 8000,
    cursorReset: false,
    cursorTruncated: false,
    dirs: 1,
    plans: 8000,
    repos: 100,
    unobserved: 0,
    notes: [],
    rows,
    topK: 20,
    maxTokens: 4000,
    full: true,
  };
  // An unbounded budget is clamped to 4000 tokens, so it cannot make the build quadratic either.
  for (const maxTokens of [4000, Infinity]) {
    const started = performance.now();
    const built = buildDigest({ ...input, maxTokens });
    const elapsed = performance.now() - started;
    // timing-exception: no-wall-clock-assertions #615 Guard digest building at 8,000 rows against quadratic scaling.
    assert.ok(elapsed <= 1000, `${maxTokens}: ${Math.round(elapsed)} ms`);
    assert.equal(built.shown.length + built.omitted.length, 8000);
    assert.ok(built.tokens <= 4000);
  }
});
