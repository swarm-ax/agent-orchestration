// S1b red tests for bounded daily lineage pruning (spec §3.2, T12).
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  listRecentPrLineage,
  openOrCreateLineageStore,
  openSafeLineageReader,
  recordCertifiedBlob,
  recordPrLineage,
} from "./entry.ts";
import {
  LINEAGE_PRUNE_BATCH_LIMIT,
  LINEAGE_PRUNE_CURSOR,
  LINEAGE_PRUNE_INTERVAL_MS,
  LINEAGE_WAL_CHECKPOINT_BYTES,
  pruneLineageIfDue,
} from "./lineage-prune.ts";

const DAY_MS = 86_400_000;
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "ao-s1b-prune-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const openTemp = (name: string, nowMs: number) => {
  const path = join(ROOT, `${name}.lineage.db`);
  const opened = openOrCreateLineageStore(path, { nowMs });
  assert.equal(opened.kind, "ok");
  return { path, store: opened.store };
};

void test("T12a: prunes inactive >90d lineage and >30d void / >90d normal blobs while preserving active families", () => {
  const now = 200 * DAY_MS;
  const { store } = openTemp("t12a", now - 150 * DAY_MS);
  try {
    // Exact-boundary fixtures (cutoff survives; cutoff - 1ms is deleted).
    const activeCut = now - 90 * DAY_MS;
    const voidCut = now - 30 * DAY_MS;
    // Inactive family: root at activeCut - 1 -> pruned; root at exact activeCut -> survives.
    recordPrLineage(store, {
      repo: "demo",
      prRef: "inactive-root",
      lineageId: "lin-inactive",
      depth: 0,
      closedHeadSha: "a".repeat(40),
      prodFiles: ["src/old.ts"],
      prodLoc: 10,
      linkedIssues: [],
      nowMs: activeCut - 1,
    });
    recordPrLineage(store, {
      repo: "demo",
      prRef: "boundary-root",
      lineageId: "lin-boundary",
      depth: 0,
      closedHeadSha: "a".repeat(40),
      prodFiles: ["src/bound.ts"],
      prodLoc: 10,
      linkedIssues: [],
      nowMs: activeCut,
    });
    // Active family: root updated 120d ago, child at exact activeCut -> BOTH must survive.
    recordPrLineage(store, {
      repo: "demo",
      prRef: "active-root",
      lineageId: "lin-active",
      depth: 0,
      closedHeadSha: "b".repeat(40),
      prodFiles: ["src/keep.ts"],
      prodLoc: 20,
      linkedIssues: [],
      nowMs: now - 120 * DAY_MS,
    });
    recordPrLineage(store, {
      repo: "demo",
      prRef: "active-child",
      lineageId: "lin-active",
      depth: 1,
      closedHeadSha: "c".repeat(40),
      prodFiles: ["src/keep.ts"],
      prodLoc: 22,
      linkedIssues: [],
      nowMs: activeCut,
    });

    // Certified blobs: exact boundary & -1ms for both void (30d) and normal (90d).
    const sha = "d".repeat(40);
    recordCertifiedBlob(store, {
      repo: "demo",
      prRef: "p1",
      path: "src/void-old.ts",
      blobSha: sha,
      depsFingerprint: "deps",
      verifiedHeadSha: sha,
      createdAtMs: voidCut - 1,
    });
    recordCertifiedBlob(store, {
      repo: "demo",
      prRef: "p1",
      path: "src/void-exact.ts",
      blobSha: sha,
      depsFingerprint: "deps",
      verifiedHeadSha: sha,
      createdAtMs: voidCut,
    });
    store.tx((db) => {
      db.prepare(
        "UPDATE certified_blobs SET verified_head_sha = verified_head_sha || '!' WHERE path LIKE 'src/void-%'",
      ).run();
    });
    recordCertifiedBlob(store, {
      repo: "demo",
      prRef: "p1",
      path: "src/normal-exact.ts",
      blobSha: sha,
      depsFingerprint: "deps",
      verifiedHeadSha: sha,
      createdAtMs: activeCut,
    });
    recordCertifiedBlob(store, {
      repo: "demo",
      prRef: "p1",
      path: "src/normal-old.ts",
      blobSha: sha,
      depsFingerprint: "deps",
      verifiedHeadSha: sha,
      createdAtMs: activeCut - 1,
    });

    const res = pruneLineageIfDue(store, now);
    assert.equal(res.ran, true);
    assert.equal(res.deletedVoidBlobs, 1);
    assert.equal(res.deletedBlobs, 1);
    assert.equal(res.deletedLineage, 1);

    const remainingLineage = listRecentPrLineage(store, "demo", 0)
      .map((r) => r.prRef)
      .sort();
    assert.deepEqual(remainingLineage, ["active-child", "active-root", "boundary-root"]);

    const remainingBlobs = (
      store.db.prepare("SELECT path FROM certified_blobs ORDER BY path").all() as { path: string }[]
    ).map((r) => r.path);
    assert.deepEqual(remainingBlobs, ["src/normal-exact.ts", "src/void-exact.ts"]);

    const cursor = store.db
      .prepare("SELECT updated_at_ms FROM rollup_cursors WHERE stream_name = ?")
      .get(LINEAGE_PRUNE_CURSOR) as { updated_at_ms: number } | undefined;
    assert.equal(cursor?.updated_at_ms, now);
  } finally {
    store.close();
  }
});

void test("T12b: daily cadence skips re-prune within 24h and runs again at >= 24h", () => {
  const now = 200 * DAY_MS;
  const { store } = openTemp("t12b", now - 100 * DAY_MS);
  try {
    assert.equal(LINEAGE_PRUNE_INTERVAL_MS, DAY_MS);
    assert.equal(pruneLineageIfDue(store, now).ran, true);
    // Insert an already-expired lineage row right after pruning; within 24h it is not touched.
    recordPrLineage(store, {
      repo: "demo",
      prRef: "late-insert",
      lineageId: "lin-late",
      depth: 0,
      closedHeadSha: "e".repeat(40),
      prodFiles: ["src/a.ts"],
      prodLoc: 1,
      linkedIssues: [],
      nowMs: now - 100 * DAY_MS,
    });
    const skipped = pruneLineageIfDue(store, now + DAY_MS - 1);
    assert.equal(skipped.ran, false);
    assert.equal(skipped.deletedLineage, 0);
    assert.equal(listRecentPrLineage(store, "demo", 0).length, 1);

    const due = pruneLineageIfDue(store, now + DAY_MS);
    assert.equal(due.ran, true);
    assert.equal(due.deletedLineage, 1);
    assert.equal(listRecentPrLineage(store, "demo", 0).length, 0);
  } finally {
    store.close();
  }
});

void test("T12c: enforces LIMIT 500 batch cap per deletion rule on a single run", () => {
  const now = 200 * DAY_MS;
  const old = now - 120 * DAY_MS;
  const { store } = openTemp("t12c", old);
  try {
    assert.equal(LINEAGE_PRUNE_BATCH_LIMIT, 500);
    const total = 520;
    const sha = "f".repeat(40);
    store.tx((db) => {
      const insLin = db.prepare(
        `INSERT INTO pr_lineage(
          repo, pr_ref, lineage_id, depth, epoch, closed_head_sha,
          prod_files_json, prod_loc, linked_issues_json, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, 0, 0, ?, '["a.ts"]', 1, '[]', ?, ?)`,
      );
      const insBlob = db.prepare(
        `INSERT INTO certified_blobs(
          repo, pr_ref, path, blob_sha, deps_fingerprint, verified_head_sha, created_at_ms
        ) VALUES (?, ?, ?, ?, 'deps', ?, ?)`,
      );
      for (let i = 0; i < total; i++) {
        insLin.run("demo", `pr-${i}`, `lin-${i}`, sha, old, old);
        insBlob.run("demo", `vp-${i}`, `src/v-${i}.ts`, sha, `${sha}!`, old);
        insBlob.run("demo", `np-${i}`, `src/n-${i}.ts`, sha, sha, old);
      }
    });

    const res = pruneLineageIfDue(store, now);
    assert.equal(res.ran, true);
    assert.equal(res.deletedVoidBlobs, 500);
    assert.equal(res.deletedBlobs, 500);
    assert.equal(res.deletedLineage, 500);

    const counts = store.read((db) => ({
      lineage: Number(db.prepare("SELECT count(*) AS n FROM pr_lineage").get()?.n),
      blobs: Number(db.prepare("SELECT count(*) AS n FROM certified_blobs").get()?.n),
    }));
    assert.equal(counts.lineage, 20);
    assert.equal(counts.blobs, 40);
  } finally {
    store.close();
  }
});

void test("T12d: runs PRAGMA wal_checkpoint(PASSIVE) when -wal exceeds 4 MiB with reader open", () => {
  const now = 200 * DAY_MS;
  const { path, store } = openTemp("t12d", now - 10 * DAY_MS);
  try {
    assert.equal(LINEAGE_WAL_CHECKPOINT_BYTES, 4 * 1024 * 1024);
    // Disable auto-checkpoint so only pruneLineageIfDue's explicit PRAGMA wal_checkpoint(PASSIVE)
    // can copy WAL frames into the main DB file.
    store.db.exec("PRAGMA wal_autocheckpoint = 0");
    const pad = "x".repeat(100_000);
    for (let round = 0; round < 45; round++) {
      store.tx((db) => {
        db.prepare(
          `INSERT INTO provider_runtime_state(provider_key, state_json, updated_at_ms)
           VALUES (?, ?, ?)
           ON CONFLICT(provider_key) DO UPDATE SET state_json = excluded.state_json`,
        ).run(`pad-${round}`, JSON.stringify(pad), now);
      });
    }
    const mainBefore = statSync(path).size;
    const walBefore = statSync(`${path}-wal`).size;
    assert.ok(walBefore > LINEAGE_WAL_CHECKPOINT_BYTES, `expected >4MiB WAL, got ${walBefore}`);
    assert.ok(mainBefore < 512 * 1024, `expected uncheckpointed main DB, got ${mainBefore}`);

    // Keep an active reader snapshot open during pruning: PASSIVE must checkpoint without blocking it.
    const reader = openSafeLineageReader(path);
    assert.equal(reader.kind, "ok");
    try {
      reader.store.db.exec("BEGIN");
      assert.equal(
        Number(
          reader.store.db.prepare("SELECT count(*) AS n FROM provider_runtime_state").get()?.n,
        ),
        45,
      );
      const res = pruneLineageIfDue(store, now);
      assert.equal(res.ran, true);
      assert.equal(res.checkpointed, true);
      assert.equal(
        Number(
          reader.store.db.prepare("SELECT count(*) AS n FROM provider_runtime_state").get()?.n,
        ),
        45,
      );
    } finally {
      reader.store.db.exec("COMMIT");
      reader.store.close();
    }
    const mainAfter = statSync(path).size;
    assert.ok(
      mainAfter > mainBefore + 3 * 1024 * 1024,
      `expected passive checkpoint to flush WAL into main DB (${mainBefore} -> ${mainAfter})`,
    );
  } finally {
    store.close();
  }
});

void test("T12e: in-transaction cadence recheck skips when a competing pruner advances the cursor first", () => {
  const now = 200 * DAY_MS;
  const { path, store } = openTemp("t12e", now - 100 * DAY_MS);
  const comp = openOrCreateLineageStore(path, { nowMs: now - 100 * DAY_MS });
  assert.equal(comp.kind, "ok");
  try {
    let raced = false;
    const wrapped = {
      ...store,
      tx: <T>(fn: Parameters<typeof store.tx<T>>[0]): T => {
        if (!raced) {
          raced = true;
          assert.equal(pruneLineageIfDue(comp.store, now).ran, true);
          recordPrLineage(comp.store, {
            repo: "demo",
            prRef: "after-comp",
            lineageId: "lin-after-comp",
            depth: 0,
            closedHeadSha: "e".repeat(40),
            prodFiles: ["src/a.ts"],
            prodLoc: 1,
            linkedIssues: [],
            nowMs: now - 100 * DAY_MS,
          });
        }
        return store.tx(fn);
      },
    };
    const res = pruneLineageIfDue(wrapped, now);
    assert.equal(res.ran, false);
    assert.equal(res.deletedLineage, 0);
    assert.deepEqual(
      listRecentPrLineage(comp.store, "demo", 0).map((r) => r.prRef),
      ["after-comp"],
    );
  } finally {
    comp.store.close();
    store.close();
  }
});
