import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  evaluateLineageGuard,
  inferLineage,
  openStateStore,
  recordPrLineage,
  type StateStore,
} from "./entry.ts";

function openTempStore(t: TestContext): StateStore {
  const root = mkdtempSync(join(tmpdir(), "lineage-epochs-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => store.close());
  return store;
}

void test("empty epochMatches falls back to depth-0 root of currentEpoch (F9)", (t) => {
  const store = openTempStore(t);
  const put = (
    prRef: string,
    depth: number,
    epoch: number,
    prodFiles: string[],
    prodLoc: number,
    nowMs: number,
  ) =>
    recordPrLineage(store, {
      repo: "owner/repo",
      prRef,
      lineageId: "lin-f9",
      depth,
      epoch,
      closedHeadSha: `s-${prRef}`,
      prodFiles,
      prodLoc,
      linkedIssues: [],
      nowMs,
    });
  put("pr:1", 0, 0, ["a", "b", "c", "d", "e"], 1200, 100);
  put("pr:2", 0, 1, ["a", "b", "c", "d", "e", "f", "g"], 750, 200);
  put("pr:3", 1, 1, ["a", "b", "c", "d", "e", "f", "g", "h"], 750, 300);

  // PR4 matches only PR1 (epoch 0), so epochMatches in epoch 1 is empty.
  const inferred = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:4",
    prodFiles: ["a", "b", "c", "d", "e", "i", "j"],
    prodLoc: 750,
    linkedIssues: [],
  });
  assert.equal(inferred.epoch, 1);
  assert.equal(inferred.parent?.prRef, "pr:2");
  assert.equal(inferred.depth, 1);
  assert.deepEqual(
    evaluateLineageGuard({
      depth: inferred.depth,
      prodLoc: 750,
      parentProdLoc: inferred.parent.prodLoc,
    }),
    { allow: true },
  );
});

void test("re-inferring and saving unchanged root PR preserves epoch (F10)", (t) => {
  const store = openTempStore(t);
  const files = ["a", "b", "c", "d", "e"];
  const put = (prRef: string, depth: number, epoch: number, prodLoc: number, nowMs: number) =>
    recordPrLineage(store, {
      repo: "owner/repo",
      prRef,
      lineageId: "lin-f10",
      depth,
      epoch,
      closedHeadSha: `s-${prRef}`,
      prodFiles: files,
      prodLoc,
      linkedIssues: [],
      nowMs,
    });
  put("pr:1", 0, 0, 1200, 100);
  put("pr:2", 0, 1, 750, 200);
  put("pr:3", 1, 1, 1200, 300);
  put("pr:4", 2, 1, 1200, 400);

  // Re-inferring PR2 excludes PR2 itself, compares 750 <= 0.65 * 1200, and returns epoch 2.
  const reInferred = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:2",
    prodFiles: files,
    prodLoc: 750,
    linkedIssues: [],
  });
  assert.equal(reInferred.depth, 0);
  assert.equal(reInferred.epoch, 2);

  // Saving unchanged PR2 must keep its existing epoch=1.
  const saved = recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:2",
    lineageId: reInferred.lineageId,
    depth: reInferred.depth,
    epoch: reInferred.epoch,
    closedHeadSha: "s-pr:2b",
    prodFiles: files,
    prodLoc: 750,
    linkedIssues: [],
    nowMs: 500,
  });
  assert.equal(saved.epoch, 1);

  const pr5 = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:5",
    prodFiles: files,
    prodLoc: 1000,
    linkedIssues: [],
  });
  assert.equal(pr5.epoch, 1);
  assert.equal(pr5.depth, 3);
  assert.equal(pr5.parent?.prRef, "pr:4");
  assert.deepEqual(
    evaluateLineageGuard({
      depth: pr5.depth,
      prodLoc: 1000,
      parentProdLoc: pr5.parent.prodLoc,
    }),
    {
      allow: false,
      reason: "lineage-split-required",
      depth: 3,
      prodLoc: 1000,
      parentProdLoc: 1200,
    },
  );
});

void test("root PR moving to a new lineage adopts the new lineage epoch (F11)", (t) => {
  const store = openTempStore(t);
  const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
  recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:x",
    lineageId: "lin-a",
    depth: 0,
    epoch: 0,
    closedHeadSha: "sha-xa",
    prodFiles: ["old.ts"],
    prodLoc: 750,
    linkedIssues: [],
    nowMs: 100,
  });
  recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:b1",
    lineageId: "lin-b",
    depth: 0,
    epoch: 1,
    closedHeadSha: "sha-b1",
    prodFiles: files,
    prodLoc: 1200,
    linkedIssues: [],
    nowMs: 200,
  });
  const inferred = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:x",
    prodFiles: files,
    prodLoc: 750,
    linkedIssues: [],
  });
  assert.equal(inferred.lineageId, "lin-b");
  assert.equal(inferred.depth, 0);
  assert.equal(inferred.epoch, 2);

  const saved = recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:x",
    lineageId: inferred.lineageId,
    depth: inferred.depth,
    epoch: inferred.epoch,
    closedHeadSha: "sha-xb",
    prodFiles: files,
    prodLoc: 750,
    linkedIssues: [],
    nowMs: 300,
  });
  assert.equal(saved.epoch, 2);

  const next = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:next",
    prodFiles: files,
    prodLoc: 1000,
    linkedIssues: [],
  });
  assert.equal(next.depth, 1);
  assert.equal(next.epoch, 2);
  assert.deepEqual(
    evaluateLineageGuard({
      depth: next.depth,
      prodLoc: 1000,
      parentProdLoc: next.parent?.prodLoc ?? 0,
    }),
    { allow: true },
  );
});

void test("zero-LOC parent does not trigger simplification reset (P2-3)", (t) => {
  const store = openTempStore(t);
  const allFiles = ["docs/guide.md", "docs/ref.md"];
  const first = recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:1",
    lineageId: "docs-lin",
    depth: 0,
    epoch: 0,
    closedHeadSha: "sha-1",
    prodFiles: [],
    allFiles,
    prodLoc: 0,
    linkedIssues: [],
    nowMs: 100,
  });
  assert.equal(first.depth, 0);
  assert.equal(first.epoch, 0);

  const second = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:2",
    prodFiles: [],
    allFiles,
    prodLoc: 0,
    linkedIssues: [],
  });
  assert.equal(second.resetBySimplification, false);
  assert.equal(second.depth, 1);
  assert.equal(second.epoch, 0);
});
