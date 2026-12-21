// B3b carry case table rows S1-S13: a certification carries only under the incarnation it was
// sealed into (see the #1481 redesign and the B3b pull request description).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  collapseCertifiedBlobs,
  lineageAccess,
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
const OTHER = "other/repo";
const work = (dir: string): string[] => [`${dir}/1.ts`, `${dir}/2.ts`, `${dir}/3.ts`];
const [A, B, C, D] = ["a", "b", "c", "d"].map(work) as [string[], string[], string[], string[]];
const head = (n: number): string => n.toString(16).padStart(40, "0");
const BLOB = "a".repeat(40);
const FP = "d".repeat(64);

function openTemp(t: TestContext): StateStore {
  const root = mkdtempSync(join(tmpdir(), "lineage-seal-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => store.close());
  return store;
}

function close(store: StateStore, prRef: string, closedHeadSha: string, files = A, repo = REPO) {
  return recordInferredLineage(store, {
    repo,
    prRef,
    prodFiles: files,
    prodLoc: 100,
    linkedIssues: [],
    closedHeadSha,
    nowMs: 100,
  });
}

const keyAt = (store: StateStore, prRef: string, at: string, files = A, repo = REPO): string =>
  close(store, prRef, at, files, repo).entry.lineageId;

function cert(
  store: StateStore,
  prRef: string,
  path: string,
  verifiedHeadSha: string,
  repo = REPO,
) {
  recordCertifiedBlob(store, {
    repo,
    prRef,
    path,
    blobSha: BLOB,
    depsFingerprint: FP,
    verifiedHeadSha,
    createdAtMs: 500,
  });
}

const begin = (access: LineageAccess, prRef: string, files = A, repo = REPO): LineageStart =>
  resolveLineageStart(access, { repo, prRef, prodFiles: files, prodLoc: 100, linkedIssues: [] });

function carried(
  access: LineageAccess,
  prRef: string,
  start: LineageStart,
  paths: string[],
  repo = REPO,
) {
  return collapseCertifiedBlobs(access, {
    repo,
    prRef,
    start,
    paths,
    observed: paths.map((path) => ({ path, blobSha: BLOB, depsFingerprint: FP })),
  }).certified;
}

/** The stored verified_head_sha: the head alone while unsealed, head + key once sealed. */
const stored = (store: StateStore, prRef: string, path: string, repo = REPO): unknown =>
  store.db
    .prepare(
      "SELECT verified_head_sha AS v FROM certified_blobs WHERE repo=? AND pr_ref=? AND path=?",
    )
    .get(repo, prRef, path)?.v;

const keyOf = (start: LineageStart): string => (start.status === "lineage" ? start.lineageId : "");
const ALL = ["a/1.ts", "a/2.ts", "b/1.ts", "c/1.ts", "d/1.ts"];

void test("S1 close: a certification recorded before the closing is sealed into it and carries", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1));
  const k1 = keyAt(store, "pr:10", head(1));
  assert.equal(stored(store, "pr:10", "a/1.ts"), head(1) + k1);
  const child = begin(ok, "pr:11");
  assert.equal(keyOf(child), k1);
  const result = collapseCertifiedBlobs(ok, {
    repo: REPO,
    prRef: "pr:11",
    start: child,
    paths: ["a/1.ts"],
    observed: [{ path: "a/1.ts", blobSha: BLOB, depsFingerprint: FP }],
  });
  assert.deepEqual(result.carried, [
    { path: "a/1.ts", donorPrRef: "pr:10", verifiedHeadSha: head(1) },
  ]);
});

void test("S2 re-close: each incarnation carries only what was certified before its own closing", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1));
  const k1 = keyAt(store, "pr:10", head(1));
  const old = begin(ok, "pr:20");
  cert(store, "pr:10", "a/2.ts", head(2));
  const k2 = keyAt(store, "pr:10", head(2));
  assert.notEqual(k2, k1);
  const child = begin(ok, "pr:21");
  assert.equal(keyOf(child), k2);
  assert.deepEqual(carried(ok, "pr:21", child, ALL), ["a/2.ts"]);
  assert.deepEqual(carried(ok, "pr:20", old, ALL), []);
});

for (const [row, files] of [
  ["S3 force-push back (B3-01)", A],
  ["S4 force-push back with another file set and base", B],
] as const)
  void test(`${row}: a closing back at an old head does not revive its certification`, (t) => {
    const store = openTemp(t);
    const ok = lineageAccess(store, {});
    cert(store, "pr:10", "a/1.ts", head(1));
    const k1 = keyAt(store, "pr:10", head(1));
    const stale = begin(ok, "pr:20");
    const k2 = keyAt(store, "pr:10", head(2));
    const k3 = keyAt(store, "pr:10", head(1), files);
    assert.equal(new Set([k1, k2, k3]).size, 3);
    const child = begin(ok, "pr:11", files);
    assert.equal(keyOf(child), k3);
    assert.deepEqual(carried(ok, "pr:11", child, ALL), []);
    // A start resolved under K1 matches the seal, but the donor's current key is K3.
    assert.equal(keyOf(stale), k1);
    assert.deepEqual(carried(ok, "pr:20", stale, ALL), []);
    assert.equal(stored(store, "pr:10", "a/1.ts"), head(1) + k1);
  });

void test("S5 force-push back, re-certified: the third life carries its own certification", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1));
  close(store, "pr:10", head(1));
  close(store, "pr:10", head(2));
  cert(store, "pr:10", "a/1.ts", head(1));
  const k3 = keyAt(store, "pr:10", head(1));
  assert.deepEqual(carried(ok, "pr:11", begin(ok, "pr:11"), ALL), ["a/1.ts"]);
  assert.equal(stored(store, "pr:10", "a/1.ts"), head(1) + k3);
});

void test("S6 a number reused over four lives carries only each life's certification", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const lives: [string[], number, string][] = [
    [A, 1, "a/1.ts"],
    [B, 2, "b/1.ts"],
    [C, 3, "c/1.ts"],
    [D, 1, "d/1.ts"],
  ];
  const keys = lives.map(([files, n, path], i) => {
    cert(store, "pr:10", path, head(n));
    const key = keyAt(store, "pr:10", head(n), files);
    const child = begin(ok, `pr:2${i}`, files);
    assert.deepEqual([i, keyOf(child), carried(ok, `pr:2${i}`, child, ALL)], [i, key, [path]]);
    return key;
  });
  assert.equal(new Set(keys).size, 4);
});

void test("S7 a certification recorded after the closing never carries into another PR", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  close(store, "pr:10", head(1));
  cert(store, "pr:10", "a/1.ts", head(1));
  const first = begin(ok, "pr:11");
  assert.deepEqual(carried(ok, "pr:11", first, ["a/1.ts"]), []);
  assert.equal(stored(store, "pr:10", "a/1.ts"), head(1));
  // A closed PR cannot reuse its own unsealed certification either.
  assert.deepEqual(carried(ok, "pr:10", begin(ok, "pr:10"), ["a/1.ts"]), []);
  const k2 = keyAt(store, "pr:10", head(2));
  assert.equal(stored(store, "pr:10", "a/1.ts"), head(1) + k2);
  assert.deepEqual(carried(ok, "pr:12", begin(ok, "pr:12"), ["a/1.ts"]), []);
  assert.deepEqual(carried(ok, "pr:11", first, ["a/1.ts"]), []);
});

void test("S8 the same key back at the same head is the same commit of one lineage", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const key = keyAt(store, "pr:10", head(1));
  cert(store, "pr:11", "a/1.ts", head(11));
  for (const n of [11, 12, 11]) assert.equal(keyAt(store, "pr:11", head(n)), key);
  assert.equal(stored(store, "pr:11", "a/1.ts"), head(11) + key);
  assert.deepEqual(carried(ok, "pr:12", begin(ok, "pr:12"), ALL), ["a/1.ts"]);
});

void test("S9 a sibling donates only to PRs first recorded after it", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const key = keyAt(store, "pr:10", head(1));
  cert(store, "pr:11", "a/1.ts", head(11));
  assert.equal(keyAt(store, "pr:11", head(11)), key);
  assert.deepEqual(carried(ok, "pr:12", begin(ok, "pr:12"), ALL), ["a/1.ts"]);
  // pr:12 is recorded first; a later sibling of its key (not a match) is sealed after it.
  assert.equal(keyAt(store, "pr:12", head(12)), key);
  recordPrLineage(store, {
    repo: REPO,
    prRef: "pr:13",
    lineageId: key,
    depth: 1,
    closedHeadSha: head(13),
    prodFiles: ["far/away.ts"],
    prodLoc: 100,
    linkedIssues: [],
    nowMs: 100,
  });
  cert(store, "pr:13", "a/2.ts", head(13) + key);
  const reopened = begin(ok, "pr:12");
  assert.equal(keyOf(reopened), key);
  assert.deepEqual(carried(ok, "pr:12", reopened, ALL), ["a/1.ts"]);
  assert.deepEqual(carried(ok, "pr:14", begin(ok, "pr:14"), ALL), ["a/1.ts", "a/2.ts"]);
});

void test("S10 a closing seals only its own repo, and repos never donate to each other", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1), OTHER);
  close(store, "pr:10", head(1));
  assert.equal(stored(store, "pr:10", "a/1.ts", OTHER), head(1));
  const other = keyAt(store, "pr:10", head(1), A, OTHER);
  assert.equal(stored(store, "pr:10", "a/1.ts", OTHER), head(1) + other);
  assert.deepEqual(carried(ok, "pr:11", begin(ok, "pr:11"), ALL), []);
  const there = begin(ok, "pr:11", A, OTHER);
  assert.deepEqual(carried(ok, "pr:11", there, ALL, OTHER), ["a/1.ts"]);
});

void test("S11 only the exact seal of the donor's current key and head carries", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const key = keyAt(store, "pr:10", head(1));
  const foreign = keyAt(store, "pr:50", head(5), C);
  const rows: [string, string, boolean][] = [
    ["x/bare.ts", head(1), false],
    ["x/tilde.ts", `${head(1)}~`, false],
    ["x/foreign.ts", head(1) + foreign, false],
    ["x/twice.ts", head(1) + key + key, false],
    ["x/short.ts", head(1) + key.slice(0, -1), false],
    ["x/upper.ts", head(1) + key.toUpperCase(), false],
    ["x/abbrev.ts", head(1).slice(0, 7) + key, false],
    ["x/other-head.ts", head(2) + key, false],
    ["x/exact.ts", head(1) + key, true],
  ];
  for (const [path, verified] of rows) cert(store, "pr:10", path, verified);
  // A row of the key written directly with an abbreviated closed head never binds a seal.
  recordPrLineage(store, {
    repo: REPO,
    prRef: "pr:70",
    lineageId: key,
    depth: 1,
    closedHeadSha: "abc1234",
    prodFiles: ["far/away.ts"],
    prodLoc: 100,
    linkedIssues: [],
    nowMs: 100,
  });
  cert(store, "pr:70", "x/short-head.ts", `abc1234${key}`);
  rows.push(["x/short-head.ts", "", false]);
  const child = begin(ok, "pr:11");
  const paths = rows.map(([path]) => path);
  const admitted = rows.filter(([, , carries]) => carries).map(([path]) => path);
  assert.deepEqual(carried(ok, "pr:11", child, paths), admitted);
});

void test("S12-S13 a closing seals only its own PR, and a replay seals nothing", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1));
  cert(store, "pr:11", "a/2.ts", head(11));
  const key = keyAt(store, "pr:10", head(1));
  assert.deepEqual(
    [stored(store, "pr:10", "a/1.ts"), stored(store, "pr:11", "a/2.ts")],
    [head(1) + key, head(11)],
  );
  cert(store, "pr:10", "a/3.ts", head(1));
  const replay = close(store, "pr:10", head(1), B);
  assert.deepEqual([replay.entry.lineageId, replay.inference], [key, undefined]);
  assert.equal(stored(store, "pr:10", "a/3.ts"), head(1));
  assert.deepEqual(carried(ok, "pr:12", begin(ok, "pr:12"), ALL), ["a/1.ts"]);
});
