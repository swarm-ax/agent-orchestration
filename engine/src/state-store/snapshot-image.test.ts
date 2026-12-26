// The review-pack snapshot image (#617 B3c-1): main stays exactly as read, while
// resolveLineageStart's admission rule still gets its in-memory TEMP table.
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  lineageAccess,
  openLineageReader,
  openStateStore,
  recordInferredLineage,
  resolveLineageStart,
  type StateStore,
} from "./entry.ts";
import { openStateSnapshot } from "./snapshot.ts";

const REPO = "owner/repo";
/** sqlite3.h result code of a statement the authorizer refused (node:sqlite exports no name). */
const SQLITE_AUTH = 23;
const head = (n: number): string => n.toString(16).padStart(40, "0");
const groups = ["a", "b", "c", "d"].map((dir) => [1, 2, 3].map((n) => `${dir}/${n}.ts`));
const quote = (text: string): string => `'${text.replaceAll("'", "''")}'`;

function temp(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "snapshot-image-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// Every entry under `dir` with its size and change times: any write or new file shows here.
const tree = (dir: string): string[] =>
  readdirSync(dir)
    .sort()
    .map((name) => {
      const stat = lstatSync(join(dir, name), { bigint: true });
      return `${name} ${stat.size} ${stat.mtimeNs} ${stat.ctimeNs}`;
    });

function close(store: StateStore, prRef: string, files: readonly string[], at: number, loc = 100) {
  recordInferredLineage(store, {
    repo: REPO,
    prRef,
    prodFiles: files,
    prodLoc: loc,
    linkedIssues: [],
    closedHeadSha: head(at),
    nowMs: at,
  });
}

void test("a snapshot image refuses every write to main and keeps TEMP tables in memory", (t) => {
  const root = temp(t);
  const path = join(root, "state.sqlite");
  const store = openStateStore(path, { nowMs: 1 });
  close(store, "1", groups[0] ?? [], 1);
  close(store, "2", groups[0] ?? [], 2);
  store.close();
  const before = tree(root);
  const reader = openStateSnapshot(path);
  t.after(() => reader.close());
  const denied = [
    "INSERT INTO pr_lineage(repo, pr_ref) VALUES ('x', 'y')",
    "UPDATE pr_lineage SET depth = 9",
    "DELETE FROM pr_lineage",
    "DROP TABLE pr_lineage",
    "CREATE TABLE main.extra(a)",
    "CREATE INDEX main.extra_depth ON pr_lineage(depth)",
    "CREATE VIEW main.extra_view AS SELECT 1",
    "CREATE TRIGGER main.extra_trigger AFTER DELETE ON pr_lineage BEGIN SELECT 1; END",
    "CREATE TEMP TRIGGER extra_trigger AFTER DELETE ON main.pr_lineage BEGIN SELECT 1; END",
    "ALTER TABLE pr_lineage RENAME TO moved",
    "ANALYZE",
    "REINDEX",
    "VACUUM",
    `VACUUM INTO ${quote(join(root, "copy.sqlite"))}`,
    `ATTACH ${quote(join(root, "attached.sqlite"))} AS attached`,
    "PRAGMA writable_schema = ON",
    "PRAGMA query_only = OFF",
    "PRAGMA main.user_version = 9",
    "PRAGMA journal_mode = DELETE",
  ];
  const refused = (error: unknown) => (error as { errcode?: unknown }).errcode === SQLITE_AUTH;
  for (const sql of denied) assert.throws(() => reader.db.exec(sql), refused, sql);
  // inferAdmitted's shadow table for a PR that already has a row (PR 1 here).
  reader.db.exec("CREATE TEMP TABLE pr_lineage AS SELECT * FROM main.pr_lineage WHERE rowid < 2");
  assert.equal(reader.db.prepare("SELECT COUNT(*) AS n FROM pr_lineage").get()?.n, 1);
  reader.db.exec("DROP TABLE temp.pr_lineage");
  assert.equal(reader.db.prepare("SELECT COUNT(*) AS n FROM pr_lineage").get()?.n, 2);
  const start = resolveLineageStart(lineageAccess(reader, {}), {
    repo: REPO,
    prRef: "1",
    prodFiles: groups[0] ?? [],
    prodLoc: 100,
    linkedIssues: [],
  });
  assert.equal(start.status, "lineage", JSON.stringify(start));
  assert.equal(start.parent, undefined);
  assert.deepEqual(tree(root), before);
});

/** A small deterministic PRNG (mulberry32), so a failing case replays exactly. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

void test("resolveLineageStart reads a snapshot the way openLineageReader reads the store", (t) => {
  const root = temp(t);
  const path = join(root, "state.sqlite");
  const next = random(617);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  let store = openStateStore(path, { nowMs: 1 });
  let compared = 0;
  for (let at = 1; at <= 48; at += 1) {
    // Reused PR numbers re-close at a new head (reopened PRs); some closings shrink (resets).
    const files = pick(groups).concat(next() < 0.3 ? [pick(pick(groups))] : []);
    close(store, String(1 + Math.floor(next() * 10)), files, at, pick([40, 100, 400]));
    if (at % 8 !== 0) continue;
    store.close();
    const snapshot = openStateSnapshot(path);
    const reader = openLineageReader(path, {});
    assert.ok(reader.ok, JSON.stringify(reader));
    try {
      for (let pr = 1; pr <= 11; pr += 1)
        for (const prodFiles of groups) {
          const input = {
            repo: REPO,
            prRef: String(pr),
            prodFiles,
            prodLoc: 100,
            linkedIssues: [],
          };
          const expected = resolveLineageStart(reader, input);
          assert.equal(expected.status, "lineage", JSON.stringify(expected));
          const label = `after ${at} closings, PR ${pr} on ${prodFiles[0]}`;
          assert.deepEqual(
            resolveLineageStart(lineageAccess(snapshot, {}), input),
            expected,
            label,
          );
          compared += 1;
        }
    } finally {
      snapshot.close();
      reader.store.close();
      store = openStateStore(path, { nowMs: 1 });
    }
  }
  store.close();
  assert.equal(compared, 6 * 11 * groups.length);
});
