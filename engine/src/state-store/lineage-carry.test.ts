import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import {
  applyScopeRatchet,
  collapseCertifiedBlobs,
  lineageAccess,
  openLineageReader,
  openStateStore,
  recordCertifiedBlob,
  recordInferredLineage,
  resolveLineageStart,
  SchemaVersionError,
  STATE_STORE_SCHEMA_DDL,
  STATE_STORE_SCHEMA_VERSION,
  type LineageStart,
  type ObservedBlob,
  type StateStore,
} from "./entry.ts";

const REPO = "owner/repo";
const FILES = ["pkg/a.ts", "pkg/b.ts", "pkg/target.ts"];
const oid = (ch: string): string => ch.repeat(40);
const fp = (ch: string): string => ch.repeat(64);
const ENV = {};

function tempDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "lineage-carry-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function openTemp(t: TestContext, path = join(tempDir(t), "state.sqlite")): StateStore {
  const store = openStateStore(path, { nowMs: 100 });
  t.after(() => store.close());
  return store;
}

function close(store: StateStore, prRef: string, head: string, nowMs: number, files = FILES) {
  return recordInferredLineage(store, {
    repo: REPO,
    prRef,
    prodFiles: files,
    prodLoc: 100,
    linkedIssues: [],
    closedHeadSha: head,
    nowMs,
  });
}

function start(store: StateStore | undefined, prRef: string, env = ENV, files = FILES) {
  const access = lineageAccess(store, env);
  return {
    access,
    start: resolveLineageStart(access, {
      repo: REPO,
      prRef,
      prodFiles: files,
      prodLoc: 100,
      linkedIssues: [],
    }),
  };
}

function certify(store: StateStore, prRef: string, path: string, head: string, blob = oid("a")) {
  return recordCertifiedBlob(store, {
    repo: REPO,
    prRef,
    path,
    blobSha: blob,
    depsFingerprint: fp("d"),
    verifiedHeadSha: head,
    createdAtMs: 500,
  });
}

function carry(
  store: StateStore | undefined,
  prRef: string,
  paths: readonly string[],
  observed: readonly ObservedBlob[],
  begin?: LineageStart,
  env = ENV,
) {
  const resolved = start(store, prRef, env);
  return collapseCertifiedBlobs(resolved.access, {
    repo: REPO,
    prRef,
    start: begin ?? resolved.start,
    paths,
    observed,
  });
}

const seen = (path: string, blob = oid("a"), deps = fp("d")): ObservedBlob => ({
  path,
  blobSha: blob,
  depsFingerprint: deps,
});

void test("a follow-up PR with a new number inherits persisted lineage and starts at v2+ r1 ratcheted", (t) => {
  const store = openTemp(t);
  const root = close(store, "pr:10", oid("1"), 100);
  assert.equal(root.entry.depth, 0);
  assert.equal(root.entry.lineageId.startsWith("~"), true);

  const b = start(store, "pr:11").start;
  assert.equal(b.status, "lineage");
  assert.equal(b.parent?.prRef, "pr:10");
  assert.deepEqual([b.depth, b.version, b.round, b.scopeRatchet], [1, 2, 1, true]);
  assert.deepEqual(applyScopeRatchet({ other: 2, security: 1 }, { lineageDepth: b.depth }), {
    "follow-up": 2,
    security: 1,
  });

  const recorded = close(store, "pr:11", oid("2"), 200);
  assert.equal(recorded.entry.lineageId, root.entry.lineageId);
  assert.equal(recorded.entry.depth, 1);
  const c = start(store, "pr:12").start;
  assert.deepEqual([c.depth, c.version, c.round, c.scopeRatchet], [2, 3, 1, true]);

  const unrelated = start(store, "pr:13", ENV, ["other/x.ts"]).start;
  assert.deepEqual([unrelated.status, unrelated.depth, unrelated.version], ["lineage", 0, 1]);
  assert.equal(unrelated.scopeRatchet, false);
  assert.throws(() => close(store, "pr:14", "abc1234", 300), RangeError);
});

void test("applyScopeRatchet ports the Python projected() ratchet cases", () => {
  const counts = { other: 2, security: 1, hang: 1 };
  assert.deepEqual(applyScopeRatchet({ other: 2, security: 1 }, { lineageDepth: 0 }), {
    other: 2,
    security: 1,
  });
  assert.deepEqual(applyScopeRatchet(counts, { lineageDepth: 1 }), {
    "follow-up": 2,
    security: 1,
    hang: 1,
  });
  assert.deepEqual(applyScopeRatchet(counts, { lineageDepth: 1, blockOtherInDelta: true }), counts);
  const boolDepth = true as unknown as number;
  assert.deepEqual(applyScopeRatchet({ other: 1 }, { lineageDepth: boolDepth }), { other: 1 });
  assert.deepEqual(
    applyScopeRatchet({ other: 1 }, { lineageDepth: 2, scope: "merge-resolution" }),
    { other: 1 },
  );
  assert.deepEqual(applyScopeRatchet({ other: 1, "follow-up": 1 }, { scope: "delta" }), {
    "follow-up": 2,
  });
  assert.deepEqual(applyScopeRatchet({ other: 1 }, { delta: true }), { "follow-up": 1 });
  assert.deepEqual(applyScopeRatchet({ security: 1 }, { lineageDepth: 3 }), { security: 1 });
});

void test("AO_NO_DAEMON, the Python engine, and a missing store degrade to no lineage and no carry", (t) => {
  const store = openTemp(t);
  close(store, "pr:10", oid("1"), 100);
  certify(store, "pr:10", "pkg/target.ts", oid("1"));
  const cases = [
    [store, { AO_NO_DAEMON: "1" }, "daemon-disabled"],
    [store, { AO_ENGINE: "python" }, "python-engine"],
    [undefined, ENV, "no-state-store"],
  ] as const;
  for (const [source, env, reason] of cases) {
    const { access, start: begin } = start(source, "pr:11", env);
    assert.equal(access.ok, false);
    assert.equal(begin.status, "no-lineage");
    assert.deepEqual(
      [begin.depth, begin.version, begin.round, begin.scopeRatchet],
      [0, 1, 1, false],
    );
    assert.equal(begin.reason, reason);
    assert.ok(begin.detail.length > 0);
    const result = carry(
      source,
      "pr:11",
      ["pkg/target.ts"],
      [seen("pkg/target.ts")],
      undefined,
      env,
    );
    assert.deepEqual(
      [result.certified, result.uncertified, result.reason],
      [[], ["pkg/target.ts"], reason],
    );
  }
  for (const path of [undefined, ""]) {
    const none = openLineageReader(path, ENV);
    assert.equal(none.ok ? "ok" : none.reason, "no-state-store");
  }
  const missing = openLineageReader(join(tempDir(t), "missing.sqlite"), ENV);
  assert.equal(missing.ok ? "ok" : missing.reason, "state-store-unavailable");
  const disabled = openLineageReader(store.path, { AO_NO_DAEMON: "1" });
  assert.equal(disabled.ok ? "ok" : disabled.reason, "daemon-disabled");
  const reader = openLineageReader(store.path, ENV);
  assert.equal(reader.ok, true);
  reader.store.close();
});

void test("certified blobs carry from PR A to lineage child PR B only when byte-identical", (t) => {
  const store = openTemp(t);
  close(store, "pr:10", oid("1"), 100);
  certify(store, "pr:10", "pkg/target.ts", oid("1"));
  certify(store, "pr:10", "pkg/a.ts", oid("1"), oid("b"));

  const ok = carry(store, "pr:11", ["pkg/target.ts", "pkg/b.ts"], [seen("pkg/target.ts")]);
  assert.deepEqual(ok.certified, ["pkg/target.ts"]);
  assert.deepEqual(ok.uncertified, ["pkg/b.ts"]);
  assert.deepEqual(ok.carried, [
    { path: "pkg/target.ts", donorPrRef: "pr:10", verifiedHeadSha: oid("1") },
  ]);
  assert.equal(ok.reason, undefined);

  const refusals: [string, readonly string[], readonly ObservedBlob[]][] = [
    ["1-byte blob change", ["pkg/target.ts"], [seen("pkg/target.ts", `${oid("a").slice(0, 39)}b`)]],
    [
      "deps change",
      ["pkg/target.ts"],
      [seen("pkg/target.ts", oid("a"), `${fp("d").slice(0, 63)}e`)],
    ],
    ["same blob under a different path", ["pkg/other.ts"], [seen("pkg/other.ts")]],
    ["renamed file", ["pkg/renamed.ts"], [seen("pkg/renamed.ts", oid("b"), fp("e"))]],
    ["abbreviated blob", ["pkg/target.ts"], [seen("pkg/target.ts", "aaaaaaa")]],
    ["uppercase blob", ["pkg/target.ts"], [seen("pkg/target.ts", oid("A"))]],
    [
      "truncated fingerprint",
      ["pkg/target.ts"],
      [seen("pkg/target.ts", oid("a"), fp("d").slice(0, 40))],
    ],
    ["no observation", ["pkg/target.ts"], []],
    [
      "duplicate observation",
      ["pkg/target.ts"],
      [seen("pkg/target.ts", oid("c")), seen("pkg/target.ts")],
    ],
  ];
  for (const [name, paths, observed] of refusals) {
    const result = carry(store, "pr:11", paths, observed);
    assert.deepEqual([name, result.certified, result.uncertified], [name, [], paths]);
  }
});

void test("carry-over refuses unrelated PRs, unbound heads, truncated records, and unsafe paths", (t) => {
  const store = openTemp(t);
  close(store, "pr:10", oid("1"), 100);
  certify(store, "pr:10", "pkg/target.ts", oid("2"));
  const unbound = carry(store, "pr:11", ["pkg/target.ts"], [seen("pkg/target.ts")]);
  assert.deepEqual(unbound.certified, []);

  certify(store, "pr:10", "pkg/target.ts", oid("1"));
  const unrelated = carry(store, "pr:13", ["pkg/target.ts"], [seen("pkg/target.ts")], {
    status: "lineage",
    lineageId: `${REPO}#pr:13`,
    depth: 0,
    epoch: 0,
    version: 1,
    round: 1,
    scopeRatchet: false,
  });
  assert.deepEqual(unrelated.certified, []);

  certify(store, "pr:10", "pkg/short.ts", oid("1"), "aaaaaaa");
  const truncated = carry(store, "pr:11", ["pkg/short.ts"], [seen("pkg/short.ts", "aaaaaaa")]);
  assert.deepEqual(truncated.certified, []);
  recordCertifiedBlob(store, {
    repo: REPO,
    prRef: "pr:10",
    path: "pkg/short-fp.ts",
    blobSha: oid("a"),
    depsFingerprint: fp("d").slice(0, 40),
    verifiedHeadSha: oid("1"),
    createdAtMs: 500,
  });
  const shortFp = seen("pkg/short-fp.ts", oid("a"), fp("d").slice(0, 40));
  assert.deepEqual(carry(store, "pr:11", ["pkg/short-fp.ts"], [shortFp]).certified, []);

  const unsafe = [
    "",
    "/pkg/target.ts",
    "../pkg/target.ts",
    "pkg//target.ts",
    "pkg\\target.ts",
    "./pkg/target.ts",
    "C:/x.ts",
    "pkg/a\0b.ts",
  ];
  for (const path of unsafe.slice(1)) certify(store, "pr:10", path, oid("1"));
  const result = carry(
    store,
    "pr:11",
    unsafe,
    unsafe.map((path) => seen(path)),
  );
  assert.deepEqual([result.certified, result.uncertified], [[], unsafe]);

  const notList = "ab" as unknown as string[];
  assert.deepEqual(carry(store, "pr:11", notList, []).uncertified, []);
  const nested = [["pkg/target.ts"]] as unknown as string[];
  assert.deepEqual(carry(store, "pr:11", nested, [seen("pkg/target.ts")]).uncertified, nested);

  certify(store, "pr:10", ":notes.ts", oid("1"));
  const colon = carry(
    store,
    "pr:11",
    [":notes.ts", "pkg/target.ts"],
    [seen(":notes.ts"), seen("pkg/target.ts")],
  );
  assert.deepEqual(colon.certified, [":notes.ts", "pkg/target.ts"]);
});

void test("PR number reuse after close cannot carry certifications across incarnations", (t) => {
  const store = openTemp(t);
  close(store, "pr:10", oid("1"), 100);
  certify(store, "pr:10", "pkg/target.ts", oid("1"));
  const paths = ["pkg/target.ts", "pkg/a.ts"];
  const child = () =>
    carry(
      store,
      "pr:11",
      paths,
      paths.map((path) => seen(path)),
    ).certified;
  assert.deepEqual(child(), ["pkg/target.ts"]);

  // The reused number certifies a path before it closes: that head is not the closed head.
  certify(store, "pr:10", "pkg/a.ts", oid("3"));
  assert.deepEqual(child(), ["pkg/target.ts"]);
  // It closes at the new head: the old incarnation's certification no longer binds.
  close(store, "pr:10", oid("3"), 400);
  assert.deepEqual(child(), ["pkg/a.ts"]);
  // A closed (reopened or reused) number cannot reuse its own pre-close certifications.
  assert.deepEqual(carry(store, "pr:10", ["pkg/a.ts"], [seen("pkg/a.ts")]).certified, []);
  // A PR that never closed keeps its own certifications, but only at a full verified head.
  certify(store, "pr:20", "pkg/b.ts", oid("9"));
  assert.deepEqual(carry(store, "pr:20", ["pkg/b.ts"], [seen("pkg/b.ts")]).carried, [
    { path: "pkg/b.ts", donorPrRef: "pr:20", verifiedHeadSha: oid("9") },
  ]);
  certify(store, "pr:30", "pkg/b.ts", "abc1234");
  assert.deepEqual(carry(store, "pr:30", ["pkg/b.ts"], [seen("pkg/b.ts")]).certified, []);

  // Reused for unrelated work, pr:10 is a new root: its provisional id is never a key.
  close(store, "pr:11", oid("4"), 500);
  certify(store, "pr:11", "pkg/c.ts", oid("4"));
  const unrelated = start(store, "pr:10", ENV, ["elsewhere/x.ts"]).start;
  assert.equal(unrelated.status === "lineage" ? unrelated.lineageId : "", `${REPO}#pr:10`);
  assert.deepEqual(
    carry(store, "pr:10", ["pkg/c.ts"], [seen("pkg/c.ts")], unrelated).certified,
    [],
  );
  assert.deepEqual(carry(store, "pr:12", ["pkg/c.ts"], [seen("pkg/c.ts")]).certified, ["pkg/c.ts"]);
});

void test("committed lineage and certified blobs replay from a real WAL; a torn tail drops the last record", (t) => {
  const dir = tempDir(t);
  const live = openTemp(t, join(dir, "live.sqlite"));
  close(live, "pr:10", oid("1"), 100);
  certify(live, "pr:10", "pkg/target.ts", oid("1"));
  assert.ok(statSync(`${live.path}-wal`).size > 32);
  const mainOnly = join(dir, "main-only.sqlite");
  copyFileSync(live.path, mainOnly);
  const withoutWal = openTemp(t, mainOnly);
  assert.equal(start(withoutWal, "pr:11").start.depth, 0, "records live only in the WAL");

  const replay = join(dir, "replay.sqlite");
  copyFileSync(live.path, replay);
  copyFileSync(`${live.path}-wal`, `${replay}-wal`);
  const replayed = openTemp(t, replay);
  assert.deepEqual(carry(replayed, "pr:11", ["pkg/target.ts"], [seen("pkg/target.ts")]).certified, [
    "pkg/target.ts",
  ]);

  const torn = join(dir, "torn.sqlite");
  copyFileSync(live.path, torn);
  copyFileSync(`${live.path}-wal`, `${torn}-wal`);
  truncateSync(`${torn}-wal`, statSync(`${torn}-wal`).size - 1);
  const recovered = openTemp(t, torn);
  assert.equal(start(recovered, "pr:11").start.depth, 1);
  const result = carry(recovered, "pr:11", ["pkg/target.ts"], [seen("pkg/target.ts")]);
  assert.deepEqual([result.certified, result.uncertified], [[], ["pkg/target.ts"]]);
});

function writeV3(path: string): DatabaseSync {
  const legacy = new DatabaseSync(path);
  const v3End = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  assert.ok(v3End > 0);
  legacy.exec(`PRAGMA journal_mode=WAL; ${STATE_STORE_SCHEMA_DDL.slice(0, v3End)}`);
  legacy.exec("INSERT INTO meta VALUES (1, 3, 10, 20)");
  legacy.exec("INSERT INTO selection_rollup VALUES ('bucket', 7, 5, 2, 120, 20)");
  return legacy;
}

void test("a real v3 WAL is reported outdated by readers and migrates to v4 with its rows intact", (t) => {
  const dir = tempDir(t);
  const legacy = writeV3(join(dir, "v3.sqlite"));
  t.after(() => legacy.close());
  const fixture = join(dir, "fixture.sqlite");
  copyFileSync(join(dir, "v3.sqlite"), fixture);
  copyFileSync(join(dir, "v3.sqlite-wal"), `${fixture}-wal`);

  const reader = openLineageReader(fixture, ENV);
  assert.equal(reader.ok ? "ok" : reader.reason, "state-store-outdated");
  const begin = resolveLineageStart(reader, {
    repo: REPO,
    prRef: "pr:11",
    prodFiles: FILES,
    prodLoc: 100,
    linkedIssues: [],
  });
  assert.deepEqual([begin.status, begin.version, begin.scopeRatchet], ["no-lineage", 1, false]);

  const migrated = openTemp(t, fixture);
  assert.equal(migrated.db.prepare("SELECT schema_version FROM meta").get()?.schema_version, 4);
  assert.equal(
    migrated.db.prepare("SELECT total_count FROM selection_rollup").get()?.total_count,
    7,
  );
  close(migrated, "pr:10", oid("1"), 100);
  certify(migrated, "pr:10", "pkg/target.ts", oid("1"));
  assert.deepEqual(carry(migrated, "pr:11", ["pkg/target.ts"], [seen("pkg/target.ts")]).certified, [
    "pkg/target.ts",
  ]);
  const upgraded = openLineageReader(fixture, ENV);
  assert.equal(upgraded.ok, true);
  upgraded.store.close();
});

void test("a store from a newer schema is refused by readers and writers instead of misread", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "newer.sqlite");
  const store = openStateStore(path, { nowMs: 1 });
  store.db.prepare("UPDATE meta SET schema_version = ?").run(STATE_STORE_SCHEMA_VERSION + 1);
  store.close();
  const reader = openLineageReader(path, ENV);
  assert.equal(reader.ok ? "ok" : reader.reason, "state-store-unsupported");
  assert.throws(() => openStateStore(path), SchemaVersionError);
});
