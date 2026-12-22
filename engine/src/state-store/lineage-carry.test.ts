// Certified-blob carry-over. Certifications are recorded before the closing they belong to,
// which seals them (see lineage-seal.test.ts for the incarnation rows).
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import {
  collapseCertifiedBlobs,
  lineageAccess,
  openStateStore,
  recordCertifiedBlob,
  recordInferredLineage,
  resolveLineageStart,
  STATE_STORE_SCHEMA_DDL,
  type LineageStart,
  type ObservedBlob,
  type StateStore,
} from "./entry.ts";
import { recordCertifiedBlob as recordStored } from "./lineage.ts";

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

void test("AO_NO_DAEMON, the Python engine, and a missing store carry nothing", (t) => {
  const store = openTemp(t);
  certify(store, "pr:10", "pkg/target.ts", oid("1"));
  close(store, "pr:10", oid("1"), 100);
  const cases = [
    [store, { AO_NO_DAEMON: "1" }, "daemon-disabled"],
    [store, { AO_ENGINE: "python" }, "python-engine"],
    [undefined, ENV, "no-state-store"],
  ] as const;
  for (const [source, env, reason] of cases) {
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
    assert.ok((result.detail ?? "").length > 0);
  }
});

void test("certified blobs carry from PR A to lineage child PR B only when byte-identical", (t) => {
  const store = openTemp(t);
  certify(store, "pr:10", "pkg/target.ts", oid("1"));
  certify(store, "pr:10", "pkg/a.ts", oid("1"), oid("b"));
  close(store, "pr:10", oid("1"), 100);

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
  certify(store, "pr:10", "pkg/unbound.ts", oid("2"));
  certify(store, "pr:10", "pkg/target.ts", oid("1"));
  certify(store, "pr:10", "pkg/short.ts", oid("1"), "aaaaaaa");
  recordCertifiedBlob(store, {
    repo: REPO,
    prRef: "pr:10",
    path: "pkg/short-fp.ts",
    blobSha: oid("a"),
    depsFingerprint: fp("d").slice(0, 40),
    verifiedHeadSha: oid("1"),
    createdAtMs: 500,
  });
  for (const path of [...unsafe.slice(1), ":notes.ts"]) certify(store, "pr:10", path, oid("1"));
  close(store, "pr:10", oid("1"), 100);

  const unbound = carry(store, "pr:11", ["pkg/unbound.ts"], [seen("pkg/unbound.ts")]);
  assert.deepEqual(unbound.certified, []);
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
  const truncated = carry(store, "pr:11", ["pkg/short.ts"], [seen("pkg/short.ts", "aaaaaaa")]);
  assert.deepEqual(truncated.certified, []);
  const shortFp = seen("pkg/short-fp.ts", oid("a"), fp("d").slice(0, 40));
  assert.deepEqual(carry(store, "pr:11", ["pkg/short-fp.ts"], [shortFp]).certified, []);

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
  certify(store, "pr:10", "pkg/target.ts", oid("1"));
  close(store, "pr:10", oid("1"), 100);
  const paths = ["pkg/target.ts", "pkg/a.ts"];
  const child = () =>
    carry(
      store,
      "pr:11",
      paths,
      paths.map((path) => seen(path)),
    ).certified;
  assert.deepEqual(child(), ["pkg/target.ts"]);

  // The reused number certifies a path before it closes: it is not sealed yet.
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
  assert.throws(() => certify(store, "pr:30", "pkg/b.ts", "abc1234"), RangeError);
  // Written outside the protocol, an abbreviated pending head is not reused either.
  recordStored(store, {
    repo: REPO,
    prRef: "pr:30",
    path: "pkg/b.ts",
    blobSha: oid("a"),
    depsFingerprint: fp("d"),
    verifiedHeadSha: "abc1234?",
    createdAtMs: 500,
  });
  assert.deepEqual(carry(store, "pr:30", ["pkg/b.ts"], [seen("pkg/b.ts")]).certified, []);

  // Reused for unrelated work, pr:10 is a new root: its provisional id is never a key.
  certify(store, "pr:11", "pkg/c.ts", oid("4"));
  close(store, "pr:11", oid("4"), 500);
  const unrelated = start(store, "pr:10", ENV, ["elsewhere/x.ts"]).start;
  assert.equal(unrelated.status === "lineage" ? unrelated.lineageId : "", `${REPO}#pr:10`);
  assert.deepEqual(
    carry(store, "pr:10", ["pkg/c.ts"], [seen("pkg/c.ts")], unrelated).certified,
    [],
  );
  assert.deepEqual(carry(store, "pr:12", ["pkg/c.ts"], [seen("pkg/c.ts")]).certified, ["pkg/c.ts"]);
});

void test("a closing and its seal replay from a real WAL together; a torn tail drops both", (t) => {
  const dir = tempDir(t);
  const live = openTemp(t, join(dir, "live.sqlite"));
  certify(live, "pr:10", "pkg/target.ts", oid("1"));
  close(live, "pr:10", oid("1"), 100);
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

  // The last frame belongs to the closing: its row and its seal are lost together, and the
  // certification is still the never-closed PR's own.
  const torn = join(dir, "torn.sqlite");
  copyFileSync(live.path, torn);
  copyFileSync(`${live.path}-wal`, `${torn}-wal`);
  truncateSync(`${torn}-wal`, statSync(`${torn}-wal`).size - 1);
  const recovered = openTemp(t, torn);
  assert.equal(start(recovered, "pr:11").start.depth, 0);
  const result = carry(recovered, "pr:11", ["pkg/target.ts"], [seen("pkg/target.ts")]);
  assert.deepEqual([result.certified, result.uncertified], [[], ["pkg/target.ts"]]);
  const own = carry(recovered, "pr:10", ["pkg/target.ts"], [seen("pkg/target.ts")]);
  assert.deepEqual(own.carried, [
    { path: "pkg/target.ts", donorPrRef: "pr:10", verifiedHeadSha: oid("1") },
  ]);
});

void test("a v3 store migrated to v4 seals and carries certifications", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "v3.sqlite");
  const legacy = new DatabaseSync(path);
  const v3End = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  assert.ok(v3End > 0);
  legacy.exec(`PRAGMA journal_mode=WAL; ${STATE_STORE_SCHEMA_DDL.slice(0, v3End)}`);
  legacy.exec("INSERT INTO meta VALUES (1, 3, 10, 20)");
  legacy.close();
  const migrated = openTemp(t, path);
  certify(migrated, "pr:10", "pkg/target.ts", oid("1"));
  close(migrated, "pr:10", oid("1"), 100);
  assert.deepEqual(carry(migrated, "pr:11", ["pkg/target.ts"], [seen("pkg/target.ts")]).certified, [
    "pkg/target.ts",
  ]);
});
