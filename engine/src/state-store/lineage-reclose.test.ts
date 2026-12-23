// Q1 of the P1-2 design (#617 L1): a PR closed for a redesign, then merged at another head. Its
// pr_lineage row is updated, never duplicated, and the merge is a new incarnation of the number,
// as every root re-close at a new head is (I4-I10). These cases pin what that does to its redesign
// (v2) and to the redesigns after it (v3), with the store's own closings and starts. Once the merge
// is recorded, later work starts from the merged incarnation: a v3 that matches it as well as v2
// starts at depth 1 under the merged key, one level below v2's chain, so the v3 monolith guard
// (depth 2) does not see it. The coordinator accepted that limit (#861); revisit it only if it
// shows up in real data. `certifiedHeads` names the heads a redesign close may seal (L1, Q2 b).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  certifiedHeads,
  collapseCertifiedBlobs,
  lineageAccess,
  openStateStore,
  recordCertifiedBlob,
  recordInferredLineage,
  resolveLineageStart,
  type LineageAccess,
  type LineageStart,
  type StateStore,
} from "./entry.ts";

const REPO = "owner/repo";
const A = ["a/1.ts", "a/2.ts", "a/3.ts"];
const head = (n: number): string => n.toString(16).padStart(40, "0");
const BLOB = "a".repeat(40);
const FP = "d".repeat(64);
const [V1, V2, V3] = ["pr:10", "pr:11", "pr:12"];

function openTemp(t: TestContext): StateStore {
  const root = mkdtempSync(join(tmpdir(), "lineage-reclose-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => store.close());
  return store;
}

const close = (store: StateStore, prRef: string, closedHeadSha: string, nowMs: number) =>
  recordInferredLineage(store, {
    repo: REPO,
    prRef,
    prodFiles: A,
    prodLoc: 100,
    linkedIssues: [],
    closedHeadSha,
    nowMs,
  }).entry;

const begin = (access: LineageAccess, prRef: string): LineageStart =>
  resolveLineageStart(access, { repo: REPO, prRef, prodFiles: A, prodLoc: 100, linkedIssues: [] });

function certify(store: StateStore, prRef: string, path: string, verifiedHeadSha: string) {
  const blob = { repo: REPO, prRef, path, blobSha: BLOB, depsFingerprint: FP };
  recordCertifiedBlob(store, { ...blob, verifiedHeadSha, createdAtMs: 500 });
}

/** The paths a start carries from its lineage's sealed certifications. */
const carried = (access: LineageAccess, prRef: string, start: LineageStart): readonly string[] =>
  collapseCertifiedBlobs(access, {
    repo: REPO,
    prRef,
    start,
    paths: A,
    observed: A.map((path) => ({ path, blobSha: BLOB, depsFingerprint: FP })),
  }).certified;

/** key, parent, depth */
const shape = (start: LineageStart): [string, string | undefined, number] =>
  start.status === "lineage" ? [start.lineageId, start.parent?.prRef, start.depth] : ["", "", -1];

const rows = (store: StateStore, prRef: string): unknown[] =>
  store.db
    .prepare("SELECT lineage_id, depth, closed_head_sha FROM pr_lineage WHERE pr_ref = ?")
    .all(prRef)
    .map((row) => [row.lineage_id, row.depth, row.closed_head_sha]);

void test("Q1: a redesign close, then a merge at another head, updates the one row; the merge is a new incarnation", (t) => {
  const store = openTemp(t);
  const access = lineageAccess(store, {});
  certify(store, V1, "a/1.ts", head(1));
  const redesign = close(store, V1, head(1), 200);
  assert.deepEqual(rows(store, V1), [[redesign.lineageId, 0, head(1)]]);
  // The redesign starts under the closed PR and carries its certification at the closed head.
  const before = begin(access, V2);
  assert.deepEqual(shape(before), [redesign.lineageId, V1, 1]);
  assert.deepEqual(carried(access, V2, before), ["a/1.ts"]);

  certify(store, V1, "a/2.ts", head(2));
  const merged = close(store, V1, head(2), 300);
  assert.notEqual(merged.lineageId, redesign.lineageId);
  assert.deepEqual(rows(store, V1), [[merged.lineageId, 0, head(2)]]);
  // A redesign not yet closed follows the merged incarnation, at the same depth.
  const after = begin(access, V2);
  assert.deepEqual(shape(after), [merged.lineageId, V1, 1]);
  assert.deepEqual(carried(access, V2, after), ["a/2.ts"]);
});

void test("Q1: a redesign closed before the merge keeps its key and depth; after the merge the next version starts from the merged incarnation", (t) => {
  const store = openTemp(t);
  const access = lineageAccess(store, {});
  const redesign = close(store, V1, head(1), 200);
  const v2 = close(store, V2, head(11), 250);
  assert.deepEqual([v2.lineageId, v2.depth], [redesign.lineageId, 1]);
  assert.deepEqual(shape(begin(access, V3)), [redesign.lineageId, V2, 2]);

  const merged = close(store, V1, head(2), 300);
  assert.deepEqual(rows(store, V2), [[redesign.lineageId, 1, head(11)]]);
  assert.deepEqual(rows(store, V1), [[merged.lineageId, 0, head(2)]]);
  // The re-closed row is the newest best match: v3 starts under the merged key, at depth 1.
  assert.deepEqual(shape(begin(access, V3)), [merged.lineageId, V1, 1]);
});

void test("certifiedHeads: the PR's pending and sealed heads, never a void, legacy or other PR's one (L1)", (t) => {
  const store = openTemp(t);
  certify(store, V1, "a/1.ts", head(1));
  certify(store, V1, "a/2.ts", head(2));
  certify(store, V2, "a/3.ts", head(9));
  assert.deepEqual([...certifiedHeads(store, REPO, V1)].sort(), [head(1), head(2)]);
  // The close seals head(2) under its key and voids head(1).
  close(store, V1, head(2), 200);
  assert.deepEqual([...certifiedHeads(store, REPO, V1)], [head(2)]);
  certify(store, V1, "a/3.ts", head(3));
  assert.deepEqual([...certifiedHeads(store, REPO, V1)].sort(), [head(2), head(3)]);
  // A legacy value (no mark) and another repo are not this PR's certifications.
  store.db
    .prepare("UPDATE certified_blobs SET verified_head_sha = ? WHERE pr_ref = ?")
    .run(head(9), V2);
  assert.deepEqual([...certifiedHeads(store, REPO, V2)], []);
  assert.deepEqual([...certifiedHeads(store, "other/repo", V1)], []);
});
