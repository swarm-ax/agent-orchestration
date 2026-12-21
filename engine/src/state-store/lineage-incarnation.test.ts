// Incarnation case table rows I1-I16 (see the #1460 description).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import {
  collapseCertifiedBlobs,
  lineageAccess,
  listRecentPrLineage,
  openStateStore,
  recordCertifiedBlob,
  recordInferredLineage,
  recordPrLineage,
  resolveLineageStart,
  type LineageAccess,
  type LineageStart,
  type StateStore,
} from "./entry.ts";

const REPO = "owner/repo";
const OTHER_REPO = "other/repo";
const KEY_RE = pythonRegex("^~[0-9a-f]{32}\\Z");
const work = (dir: string): string[] => [`${dir}/1.ts`, `${dir}/2.ts`, `${dir}/3.ts`];
const [A, B, C, D] = ["a", "b", "c", "d"].map(work) as [string[], string[], string[], string[]];
const head = (n: number): string => n.toString(16).padStart(40, "0");
const BLOB = "a".repeat(40);
const FP = "d".repeat(64);

function openTemp(t: TestContext): StateStore {
  const root = mkdtempSync(join(tmpdir(), "lineage-incarnation-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => store.close());
  return store;
}

type Close = { files?: string[]; nowMs?: number; prodLoc?: number; repo?: string };

function close(store: StateStore, prRef: string, closedHeadSha: string, options: Close = {}) {
  return recordInferredLineage(store, {
    repo: options.repo ?? REPO,
    prRef,
    prodFiles: options.files ?? A,
    prodLoc: options.prodLoc ?? 100,
    linkedIssues: [],
    closedHeadSha,
    nowMs: options.nowMs ?? 100,
  });
}

function certify(store: StateStore, prRef: string, path: string, verifiedHeadSha: string) {
  recordCertifiedBlob(store, {
    repo: REPO,
    prRef,
    path,
    blobSha: BLOB,
    depsFingerprint: FP,
    verifiedHeadSha,
    createdAtMs: 500,
  });
}

const begin = (access: LineageAccess, prRef: string, files = A): LineageStart =>
  resolveLineageStart(access, {
    repo: REPO,
    prRef,
    prodFiles: files,
    prodLoc: 100,
    linkedIssues: [],
  });

function carried(access: LineageAccess, prRef: string, start: LineageStart, paths: string[]) {
  return collapseCertifiedBlobs(access, {
    repo: REPO,
    prRef,
    start,
    paths,
    observed: paths.map((path) => ({ path, blobSha: BLOB, depsFingerprint: FP })),
  }).certified;
}

const keyOf = (start: LineageStart): string => (start.status === "lineage" ? start.lineageId : "");
const rowCount = (store: StateStore): unknown =>
  store.db.prepare("SELECT COUNT(*) AS n FROM pr_lineage").get()?.n;

void test("I1-I3: a root gets a random key, and replaying a closing is a no-op", (t) => {
  const store = openTemp(t);
  const root = close(store, "pr:10", head(1));
  assert.equal(KEY_RE.test(root.entry.lineageId), true);
  assert.deepEqual([root.entry.depth, root.inference?.parent], [0, undefined]);

  const child = close(store, "pr:11", head(2), { nowMs: 200 });
  assert.deepEqual([child.entry.lineageId, child.entry.depth], [root.entry.lineageId, 1]);
  for (const nowMs of [300, 400]) {
    const again = close(store, "pr:10", head(1), { nowMs });
    assert.deepEqual([again.entry, again.inference], [root.entry, undefined]);
    const childAgain = close(store, "pr:11", head(2), { nowMs, files: B });
    assert.deepEqual([childAgain.entry, childAgain.inference], [child.entry, undefined]);
  }
  const rows = listRecentPrLineage(store, REPO, 0).map((row) => [row.prRef, row.depth]);
  assert.deepEqual(rows, [
    ["pr:11", 1],
    ["pr:10", 0],
  ]);
  assert.equal(begin(lineageAccess(store, {}), "pr:12").depth, 2);
});

void test("I4-I5: a re-close follows only PRs first recorded before it", (t) => {
  const store = openTemp(t);
  const root = close(store, "pr:10", head(1)).entry;
  close(store, "pr:11", head(2));
  // pr:10 closes again at a new head with the same work: pr:11 descends from it.
  const reclosed = close(store, "pr:10", head(3), { nowMs: 300 });
  const { lineageId } = reclosed.entry;
  assert.deepEqual([reclosed.entry.depth, reclosed.entry.epoch], [0, 0]);
  assert.deepEqual(reclosed.inference, {
    lineageId,
    depth: 0,
    epoch: 0,
    similarity: 0,
    sharedIssues: [],
    resetBySimplification: false,
  });
  assert.equal(KEY_RE.test(lineageId), true);
  assert.notEqual(lineageId, root.lineageId);

  // A reopened follow-up keeps its place behind the older PR.
  const store2 = openTemp(t);
  const first = close(store2, "pr:10", head(1)).entry;
  close(store2, "pr:11", head(2));
  const follow = close(store2, "pr:11", head(4), { nowMs: 300 });
  assert.deepEqual(
    [follow.entry.depth, follow.entry.lineageId, follow.inference?.parent?.prRef],
    [1, first.lineageId, "pr:10"],
  );
});

void test("I6-I7: three incarnations of one number never share certifications", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  close(store, "pr:10", head(1));
  const first = close(store, "pr:11", head(11)).entry;
  certify(store, "pr:11", "a/1.ts", head(11));
  const second = close(store, "pr:10", head(3), { files: B }).entry;
  assert.notEqual(second.lineageId, first.lineageId);
  close(store, "pr:12", head(12), { files: B });
  certify(store, "pr:12", "b/1.ts", head(12));
  assert.deepEqual(carried(ok, "pr:19", begin(ok, "pr:19", B), ["b/1.ts"]), ["b/1.ts"]);

  // The third close at the same head H3 is a replay of the second: nothing new is recorded.
  const third = close(store, "pr:10", head(3), { files: C, nowMs: 900 });
  assert.deepEqual([third.entry, third.inference], [second, undefined]);
  const followC = begin(ok, "pr:13", C);
  assert.equal(followC.status === "lineage" ? followC.parent : "none", undefined);
  assert.deepEqual(carried(ok, "pr:13", followC, ["a/1.ts", "b/1.ts"]), []);

  // At a new head the third incarnation gets its own key.
  const fresh = close(store, "pr:10", head(5), { files: C }).entry;
  const keys = new Set([first.lineageId, second.lineageId, fresh.lineageId]);
  assert.equal(keys.size, 3);
  const followFresh = begin(ok, "pr:14", C);
  assert.equal(keyOf(followFresh), fresh.lineageId);
  assert.deepEqual(carried(ok, "pr:14", followFresh, ["a/1.ts", "b/1.ts"]), []);
});

void test("I8: a PR named like a derived id cannot join another incarnation", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const literal = close(store, `pr:10@${head(3)}`, head(30), { files: C }).entry;
  close(store, "pr:15", head(15), { files: C });
  certify(store, "pr:15", "c/1.ts", head(15));
  close(store, "pr:10", head(1));
  close(store, "pr:11", head(11));
  const reused = close(store, "pr:10", head(3), { files: B }).entry;
  assert.notEqual(reused.lineageId, literal.lineageId);
  const followB = begin(ok, "pr:12", B);
  assert.equal(keyOf(followB), reused.lineageId);
  assert.deepEqual(carried(ok, "pr:12", followB, ["c/1.ts"]), []);
  assert.deepEqual(carried(ok, "pr:16", begin(ok, "pr:16", C), ["c/1.ts"]), ["c/1.ts"]);
});

void test("I9: four incarnations of one number each carry only their own certification", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const works = [A, B, C, D];
  const keys = works.map((files, k) => {
    close(store, "pr:10", head(k + 1), { files });
    const follower = close(store, `pr:2${k}`, head(20 + k), { files }).entry;
    certify(store, `pr:2${k}`, `w${k}/x.ts`, head(20 + k));
    return follower.lineageId;
  });
  assert.equal(new Set(keys).size, 4);
  const paths = works.map((_, k) => `w${k}/x.ts`);
  for (const [k, files] of works.entries()) {
    const last = begin(ok, `pr:3${k}`, files);
    assert.equal(keyOf(last), keys[k]);
    assert.deepEqual(carried(ok, `pr:3${k}`, last, paths), [`w${k}/x.ts`]);
  }
});

void test("I10-I11: a start resolved before a root was reused stops admitting donors", (t) => {
  for (const files of [B, A]) {
    const store = openTemp(t);
    const ok = lineageAccess(store, {});
    close(store, "pr:10", head(1));
    const old = begin(ok, "pr:20");
    certify(store, "pr:10", "a/2.ts", head(1));
    assert.deepEqual(carried(ok, "pr:20", old, ["a/2.ts"]), ["a/2.ts"]);
    const reused = close(store, "pr:10", head(2), { files }).entry;
    assert.notEqual(reused.lineageId, keyOf(old));
    certify(store, "pr:10", "a/1.ts", head(2));
    assert.deepEqual(carried(ok, "pr:20", old, ["a/1.ts", "a/2.ts"]), []);
  }
});

void test("I12-I13: an allocated key already stored in any repo aborts the close", (t) => {
  for (const repo of [REPO, OTHER_REPO]) {
    const store = openTemp(t);
    const taken = close(store, "pr:10", head(1), { repo }).entry.lineageId;
    const bytes = Buffer.from(taken.slice(1), "hex");
    const draw = t.mock.method(crypto, "randomBytes", () => bytes);
    assert.throws(() => close(store, "pr:50", head(5), { files: D }), {
      message: "lineage key collision; retry recordInferredLineage",
    });
    draw.mock.restore();
    assert.equal(rowCount(store), 1);
    assert.equal(KEY_RE.test(close(store, "pr:50", head(5), { files: D }).entry.lineageId), true);
  }
});

void test("I14-I15: only an allocated key with a parent admits other PRs' certifications", (t) => {
  const hex = "0123456789abcdef".repeat(2);
  const cases: [string, boolean][] = [
    [`~${hex}`, true],
    [`${REPO}#pr:60`, false],
    [`x~${hex}`, false],
    [`~${hex}x`, false],
    [`~${hex.slice(1)}`, false],
    [`~${hex.toUpperCase()}`, false],
  ];
  for (const [lineageId, admitted] of cases) {
    const store = openTemp(t);
    const ok = lineageAccess(store, {});
    recordPrLineage(store, {
      repo: REPO,
      prRef: "pr:60",
      lineageId,
      depth: 0,
      closedHeadSha: head(6),
      prodFiles: D,
      prodLoc: 100,
      linkedIssues: [],
      nowMs: 100,
    });
    certify(store, "pr:60", "d/1.ts", head(6));
    const live = begin(ok, "pr:61", D);
    assert.equal(keyOf(live), lineageId);
    assert.deepEqual(
      [lineageId, carried(ok, "pr:61", live, ["d/1.ts"]).length],
      [lineageId, admitted ? 1 : 0],
    );
    if (live.status !== "lineage" || !admitted) continue;
    const { parent, ...bare } = live;
    assert.equal(parent?.prRef, "pr:60");
    assert.deepEqual(carried(ok, "pr:61", bare, ["d/1.ts"]), []);
  }
});

void test("I16: a simplification reset keeps the incarnation key", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const root = close(store, "pr:10", head(1)).entry;
  const reset = close(store, "pr:11", head(11), { prodLoc: 60 });
  assert.equal(reset.inference?.resetBySimplification, true);
  assert.deepEqual(
    [reset.entry.depth, reset.entry.epoch, reset.entry.lineageId],
    [0, 1, root.lineageId],
  );
  certify(store, "pr:11", "a/1.ts", head(11));
  const next = begin(ok, "pr:12");
  assert.equal(keyOf(next), root.lineageId);
  assert.deepEqual(carried(ok, "pr:12", next, ["a/1.ts"]), ["a/1.ts"]);
});
