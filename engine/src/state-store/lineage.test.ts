import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import {
  evaluateLineageGuard,
  findCertifiedBlob,
  inferLineage,
  jaccardSimilarity,
  listRecentPrLineage,
  openStateReader,
  openStateStore,
  recordCertifiedBlob,
  recordPrLineage,
  STATE_STORE_SCHEMA_DDL,
  STATE_STORE_SCHEMA_VERSION,
  type StateStore,
} from "./entry.ts";

function makeTempDbPath(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "lineage-wal-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "state.sqlite");
}

function openTempStore(t: TestContext): { path: string; store: StateStore } {
  const path = makeTempDbPath(t);
  const store = openStateStore(path, { nowMs: 100 });
  t.after(() => store.close());
  return { path, store };
}

void test("v3 migration upgrades atomically to v4 while preserving existing rows", (t) => {
  const path = makeTempDbPath(t);
  using legacy = new DatabaseSync(path);
  const v3End = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  assert.ok(v3End > 0);
  legacy.exec(`
    PRAGMA journal_mode=WAL;
    ${STATE_STORE_SCHEMA_DDL.slice(0, v3End)}
    INSERT INTO meta VALUES (1, 3, 10, 20);
    INSERT INTO selection_rollup VALUES ('bucket', 7, 5, 2, 120, 20);
    INSERT INTO etag_cache VALUES ('k1', '"e1"', '{}', 15, 999, 20);
    INSERT INTO effort_ceilings VALUES ('scope', 'high', 'reason', 'src', 15, 999);
  `);
  assert.throws(() => openStateReader(path), { found: 3, expected: STATE_STORE_SCHEMA_VERSION });

  // Roll back v4 tables if the DDL fails midway.
  legacy.exec("CREATE INDEX certified_blobs ON selection_rollup(total_count)");
  assert.throws(() => openStateStore(path, { nowMs: 50 }));
  assert.equal(legacy.prepare("SELECT schema_version FROM meta").get()?.schema_version, 3);
  assert.equal(
    legacy.prepare("SELECT name FROM sqlite_master WHERE name = 'pr_lineage'").get(),
    undefined,
  );
  legacy.exec("DROP INDEX certified_blobs");

  const store = openStateStore(path, { nowMs: 50 });
  t.after(() => store.close());
  const meta = store.db.prepare("SELECT * FROM meta").get();
  assert.equal(meta?.schema_version, 4);
  assert.equal(meta.created_at_ms, 10);
  assert.equal(meta.updated_at_ms, 50);
  assert.equal(store.db.prepare("SELECT total_count FROM selection_rollup").get()?.total_count, 7);
  assert.equal(store.db.prepare("SELECT etag FROM etag_cache").get()?.etag, '"e1"');
  assert.equal(
    store.db.prepare("SELECT max_effort FROM effort_ceilings").get()?.max_effort,
    "high",
  );
  assert.equal(listRecentPrLineage(store, "owner/repo", 0).length, 0);
});

void test("jaccardSimilarity handles identical, partial, disjoint, duplicates, and empty sets", () => {
  assert.equal(jaccardSimilarity([], []), 0);
  assert.equal(jaccardSimilarity(["a.ts"], []), 0);
  assert.equal(jaccardSimilarity(["a.ts", "a.ts"], ["a.ts"]), 1);
  assert.equal(jaccardSimilarity(["a.ts", "b.ts"], ["c.ts", "d.ts"]), 0);
  assert.equal(jaccardSimilarity(["a.ts", "b.ts", "c.ts"], ["a.ts", "b.ts", "d.ts"]), 0.5);
});

void test("recordPrLineage and listRecentPrLineage persist, upsert, and scope by repo and time", (t) => {
  const { store } = openTempStore(t);
  const first = recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:10",
    lineageId: "lin-1",
    depth: 0,
    closedHeadSha: "sha-1",
    prodFiles: ["src/b.ts", "src/a.ts", "src/a.ts"],
    prodLoc: 800,
    linkedIssues: ["#10", "#10"],
    nowMs: 1000,
  });
  assert.deepEqual(first.prodFiles, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(first.linkedIssues, ["#10"]);
  assert.equal(first.createdAtMs, 1000);

  const updated = recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:10",
    lineageId: "lin-1",
    depth: 0,
    closedHeadSha: "sha-2",
    prodFiles: ["src/a.ts", "src/b.ts"],
    prodLoc: 820,
    linkedIssues: ["#10"],
    nowMs: 2000,
  });
  assert.equal(updated.createdAtMs, 1000);
  assert.equal(updated.updatedAtMs, 2000);
  assert.equal(updated.closedHeadSha, "sha-2");

  recordPrLineage(store, {
    repo: "other/repo",
    prRef: "pr:10",
    lineageId: "lin-other",
    depth: 0,
    closedHeadSha: "sha-o",
    prodFiles: ["src/a.ts", "src/b.ts"],
    prodLoc: 100,
    linkedIssues: ["#10"],
    nowMs: 2500,
  });

  assert.equal(listRecentPrLineage(store, "owner/repo", 1500).length, 1);
  assert.equal(listRecentPrLineage(store, "owner/repo", 2001).length, 0);
  assert.equal(listRecentPrLineage(store, "other/repo", 0).length, 1);
});

void test("inferLineage matches via Jaccard >= 0.60, issue + Jaccard >= 0.40, and resets on simplification", (t) => {
  const { store } = openTempStore(t);
  const parent = recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:100",
    lineageId: "lin-100",
    depth: 1,
    closedHeadSha: "sha-100",
    prodFiles: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
    prodLoc: 1000,
    linkedIssues: ["#42"],
    nowMs: 1000,
  });

  // Jaccard = 3/5 = 0.60 without shared issue matches and increments depth.
  const jaccardMatch = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:101",
    prodFiles: ["a.ts", "b.ts", "c.ts"],
    prodLoc: 700,
    linkedIssues: ["#99"],
  });
  assert.equal(jaccardMatch.lineageId, parent.lineageId);
  assert.equal(jaccardMatch.depth, 2);
  assert.equal(jaccardMatch.similarity, 0.6);
  assert.equal(jaccardMatch.resetBySimplification, false);

  // Jaccard = 2/8 = 0.25 without shared issue does NOT match.
  const noMatch = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:102",
    prodFiles: ["a.ts", "b.ts", "x.ts", "y.ts", "z.ts"],
    prodLoc: 700,
    linkedIssues: ["#99"],
  });
  assert.equal(noMatch.depth, 0);
  assert.equal(noMatch.parent, undefined);

  // Exactly 0.40 Jaccard: 2 shared out of 5 union (["a","b","c","d"] vs ["a","b","x"]).
  recordPrLineage(store, {
    repo: "owner/repo",
    prRef: "pr:200",
    lineageId: "lin-200",
    depth: 1,
    closedHeadSha: "sha-200",
    prodFiles: ["f1.ts", "f2.ts", "f3.ts", "f4.ts"],
    prodLoc: 1000,
    linkedIssues: ["#55"],
    nowMs: 1200,
  });

  const belowIssueThreshold = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:201",
    prodFiles: ["f1.ts", "f2.ts", "g1.ts"],
    prodLoc: 800,
    linkedIssues: [],
  });
  assert.equal(belowIssueThreshold.parent, undefined);

  const issueMatch = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:202",
    prodFiles: ["f1.ts", "f2.ts", "g1.ts"],
    prodLoc: 800,
    linkedIssues: ["#55"],
  });
  assert.equal(issueMatch.lineageId, "lin-200");
  assert.equal(issueMatch.depth, 2);
  assert.deepEqual(issueMatch.sharedIssues, ["#55"]);

  // Simplification / clean split reset: prodLoc <= 0.65 * parent.prodLoc resets depth to 0.
  const simplified = inferLineage(store, {
    repo: "owner/repo",
    prRef: "pr:203",
    prodFiles: ["f1.ts", "f2.ts", "g1.ts"],
    prodLoc: 650,
    linkedIssues: ["#55"],
  });
  assert.equal(simplified.lineageId, "lin-200");
  assert.equal(simplified.depth, 0);
  assert.equal(simplified.resetBySimplification, true);
});

void test("evaluateLineageGuard allows v2, blocks v3+ unsplit monoliths, and allows <=50% splits or <=600 LOC", () => {
  // v1 (depth 0) and v2 (depth 1) allowed even for large clones.
  assert.deepEqual(evaluateLineageGuard({ depth: 0, prodLoc: 1200, parentProdLoc: 1200 }), {
    allow: true,
  });
  assert.deepEqual(evaluateLineageGuard({ depth: 1, prodLoc: 1200, parentProdLoc: 1200 }), {
    allow: true,
  });

  // v3+ (depth >= 2) monolith blocked (> 600 LOC and > 50% parentProdLoc).
  assert.deepEqual(evaluateLineageGuard({ depth: 2, prodLoc: 601, parentProdLoc: 1200 }), {
    allow: false,
    reason: "lineage-split-required",
    depth: 2,
    prodLoc: 601,
    parentProdLoc: 1200,
  });

  // v3+ split (<= 50% of parentProdLoc) allowed.
  assert.deepEqual(evaluateLineageGuard({ depth: 2, prodLoc: 600, parentProdLoc: 1200 }), {
    allow: true,
  });
  assert.deepEqual(evaluateLineageGuard({ depth: 3, prodLoc: 700, parentProdLoc: 1400 }), {
    allow: true,
  });

  // v3+ small PR (<= 600 LOC even if > 50% of parentProdLoc) allowed.
  assert.deepEqual(evaluateLineageGuard({ depth: 2, prodLoc: 600, parentProdLoc: 600 }), {
    allow: true,
  });
});

void test("certified_blobs carries over exact matches and fails closed on 1-byte blob or deps changes", (t) => {
  const { store } = openTempStore(t);
  const blob = recordCertifiedBlob(store, {
    repo: "owner/repo",
    prRef: "pr:10",
    path: "engine/src/state-store/lineage.ts",
    blobSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    depsFingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    verifiedHeadSha: "cccccccccccccccccccccccccccccccccccccccc",
    createdAtMs: 500,
  });

  assert.deepEqual(
    findCertifiedBlob(store, {
      repo: "owner/repo",
      prRef: "pr:10",
      path: "engine/src/state-store/lineage.ts",
      blobSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      depsFingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    }),
    blob,
  );

  // 1-byte blob_sha change invalidates.
  assert.equal(
    findCertifiedBlob(store, {
      repo: "owner/repo",
      prRef: "pr:10",
      path: "engine/src/state-store/lineage.ts",
      blobSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab",
      depsFingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    }),
    undefined,
  );

  // 1-byte deps_fingerprint change invalidates.
  assert.equal(
    findCertifiedBlob(store, {
      repo: "owner/repo",
      prRef: "pr:10",
      path: "engine/src/state-store/lineage.ts",
      blobSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      depsFingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbc",
    }),
    undefined,
  );

  // Different PR ref does not leak carry-over.
  assert.equal(
    findCertifiedBlob(store, {
      repo: "owner/repo",
      prRef: "pr:11",
      path: "engine/src/state-store/lineage.ts",
      blobSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      depsFingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    }),
    undefined,
  );
});
