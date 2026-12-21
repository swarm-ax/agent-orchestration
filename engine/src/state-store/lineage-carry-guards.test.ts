import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  applyScopeRatchet,
  collapseCertifiedBlobs,
  lineageAccess,
  openLineageReader,
  openStateStore,
  recordCertifiedBlob,
  recordInferredLineage,
  recordPrLineage,
  resolveLineageStart,
  type LineageAccess,
  type LineageStart,
  type ObservedBlob,
  type StateReader,
  type StateStore,
} from "./entry.ts";

const REPO = "owner/repo";
const OTHER_REPO = "other/repo";
const FILES = ["pkg/a.ts", "pkg/b.ts", "pkg/target.ts"];
const NEW_WORK = ["new/x.ts", "new/y.ts", "new/z.ts", "pkg/a.ts"];
const oid = (ch: string): string => ch.repeat(40);
const FP = "d".repeat(64);

function openTemp(t: TestContext): StateStore {
  const root = mkdtempSync(join(tmpdir(), "lineage-guards-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => store.close());
  return store;
}

const inferInput = (prRef: string, files = FILES, repo = REPO) => ({
  repo,
  prRef,
  prodFiles: files,
  prodLoc: 100,
  linkedIssues: [],
});

function close(store: StateStore, prRef: string, head: string, files = FILES, repo = REPO) {
  return recordInferredLineage(store, {
    ...inferInput(prRef, files, repo),
    closedHeadSha: head,
    nowMs: 100,
  }).entry;
}

function certify(store: StateStore, prRef: string, path: string, head: string, repo = REPO) {
  recordCertifiedBlob(store, {
    repo,
    prRef,
    path,
    blobSha: oid("a"),
    depsFingerprint: FP,
    verifiedHeadSha: head,
    createdAtMs: 500,
  });
}

function begin(access: LineageAccess, prRef: string, files = FILES, repo = REPO): LineageStart {
  return resolveLineageStart(access, inferInput(prRef, files, repo));
}

function carry(
  access: LineageAccess,
  prRef: string,
  path: string,
  start: LineageStart,
  repo = REPO,
) {
  return collapseCertifiedBlobs(access, {
    repo,
    prRef,
    start,
    paths: [path],
    observed: [{ path, blobSha: oid("a"), depsFingerprint: FP }],
  });
}

void test("a number reused as the root of unrelated work starts a new lineage incarnation", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const old = close(store, "pr:10", oid("1"));
  close(store, "pr:11", oid("2"));
  certify(store, "pr:11", "pkg/a.ts", oid("2"));

  const reused = close(store, "pr:10", oid("3"), NEW_WORK);
  assert.equal(reused.depth, 0);
  assert.notEqual(reused.lineageId, old.lineageId);
  const follower = begin(ok, "pr:12", NEW_WORK);
  assert.equal(follower.status === "lineage" ? follower.parent?.prRef : "", "pr:10");
  assert.deepEqual(carry(ok, "pr:12", "pkg/a.ts", follower).certified, []);

  // The old incarnation still continues through pr:11 and keeps its certification.
  const continued = begin(ok, "pr:13");
  assert.equal(continued.status === "lineage" ? continued.lineageId : "", old.lineageId);
  assert.deepEqual(carry(ok, "pr:13", "pkg/a.ts", continued).certified, ["pkg/a.ts"]);
  // Re-closing the reused root at the same head keeps its incarnation stable.
  assert.equal(close(store, "pr:10", oid("3"), NEW_WORK).lineageId, reused.lineageId);
});

void test("corrupt rows, missing tables, locks, and unreadable pages fail closed with a reason", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  close(store, "pr:10", oid("1"));
  certify(store, "pr:10", "pkg/a.ts", oid("1"));
  const good = begin(ok, "pr:11");
  assert.equal(good.status, "lineage");

  const expectNoLineage = (access: LineageAccess, text: string) => {
    const start = begin(access, "pr:11");
    assert.equal(start.status, "no-lineage");
    assert.equal(start.reason, "state-store-error");
    assert.ok(start.detail.includes(text));
    const result = carry(access, "pr:11", "pkg/a.ts", good);
    assert.deepEqual(
      [result.certified, result.uncertified, result.carried],
      [[], ["pkg/a.ts"], []],
    );
    assert.equal(result.reason, "state-store-error");
    assert.equal(result.detail?.includes(text), true);
  };

  const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
  const locked: StateReader = {
    ...store,
    read() {
      throw busy;
    },
  };
  expectNoLineage(lineageAccess(locked, {}), "database is locked");

  store.db.exec("UPDATE pr_lineage SET prod_files_json = '{'");
  const corrupt = begin(ok, "pr:11");
  assert.deepEqual(
    [corrupt.status, corrupt.version, corrupt.scopeRatchet],
    ["no-lineage", 1, false],
  );
  store.db.exec(`UPDATE pr_lineage SET prod_files_json = '${JSON.stringify(FILES)}'`);
  assert.equal(begin(ok, "pr:11").status, "lineage");

  store.db.exec("DROP TABLE certified_blobs");
  const missing = carry(ok, "pr:11", "pkg/a.ts", good);
  assert.deepEqual([missing.certified, missing.reason], [[], "state-store-error"]);
  assert.equal(missing.detail?.includes("no such table"), true);
});

void test("a corrupt lineage page on disk fails closed instead of throwing", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lineage-guards-page-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.sqlite");
  const store = openStateStore(path, { nowMs: 100 });
  close(store, "pr:10", oid("1"));
  const root = store.db
    .prepare("SELECT rootpage FROM sqlite_master WHERE name = 'pr_lineage'")
    .get();
  const size = Number(store.db.prepare("PRAGMA page_size").get()?.page_size);
  store.close(); // The last close checkpoints the WAL into the main file.
  const fd = openSync(path, "r+");
  writeSync(fd, Buffer.alloc(size, 0xff), 0, size, (Number(root?.rootpage) - 1) * size);
  closeSync(fd);
  const reader = openLineageReader(path, {});
  assert.equal(reader.ok, true);
  t.after(() => reader.store.close());
  const start = begin(reader, "pr:11");
  assert.deepEqual(
    [start.status, start.status === "no-lineage" ? start.reason : ""],
    ["no-lineage", "state-store-error"],
  );
});

void test("donor admission checks the lineage, the repo, and both join keys", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  close(store, "pr:10", oid("1"));
  const child = begin(ok, "pr:11");
  assert.equal(child.status === "lineage" ? child.parent?.prRef : "", "pr:10");

  // Another lineage with its own parent chain cannot donate.
  close(store, "pr:50", oid("5"), ["other/x.ts"]);
  certify(store, "pr:50", "pkg/x.ts", oid("5"));
  assert.deepEqual(carry(ok, "pr:11", "pkg/x.ts", child).certified, []);

  // A PR that never closed, certified at the donor's closed head, is not in the lineage.
  certify(store, "pr:40", "pkg/y.ts", oid("1"));
  assert.deepEqual(carry(ok, "pr:11", "pkg/y.ts", child).certified, []);

  // Another repo's lineage row with a colliding id never vouches for this repo.
  recordPrLineage(store, {
    repo: OTHER_REPO,
    prRef: "pr:41",
    lineageId: `${REPO}#pr:10`,
    depth: 1,
    closedHeadSha: oid("7"),
    prodFiles: FILES,
    prodLoc: 100,
    linkedIssues: [],
    nowMs: 100,
  });
  certify(store, "pr:41", "pkg/z.ts", oid("7"));
  assert.deepEqual(carry(ok, "pr:11", "pkg/z.ts", child).certified, []);

  // The same PR number in another repo: neither its certifications nor its close leak.
  const own = begin(ok, "pr:20");
  certify(store, "pr:20", "pkg/w.ts", oid("8"), OTHER_REPO);
  assert.deepEqual(carry(ok, "pr:20", "pkg/w.ts", own).certified, []);
  certify(store, "pr:20", "pkg/v.ts", oid("8"));
  close(store, "pr:20", oid("8"), ["far/away.ts"], OTHER_REPO);
  assert.deepEqual(carry(ok, "pr:20", "pkg/v.ts", own).certified, ["pkg/v.ts"]);
});

void test("collapse refuses when access and start disagree", (t) => {
  const store = openTemp(t);
  close(store, "pr:10", oid("1"));
  certify(store, "pr:10", "pkg/a.ts", oid("1"));
  const ok = lineageAccess(store, {});
  const off = lineageAccess(store, { AO_NO_DAEMON: "1" });
  const live = begin(ok, "pr:11");
  const degraded = begin(off, "pr:11");
  assert.deepEqual(carry(ok, "pr:11", "pkg/a.ts", live).certified, ["pkg/a.ts"]);

  const staleStart = carry(ok, "pr:11", "pkg/a.ts", degraded);
  assert.deepEqual([staleStart.certified, staleStart.reason], [[], "daemon-disabled"]);
  const offAccess = carry(off, "pr:11", "pkg/a.ts", live);
  assert.deepEqual([offAccess.certified, offAccess.reason], [[], "daemon-disabled"]);
  const python = openLineageReader(store.path, { AO_ENGINE: "python" });
  assert.equal(python.ok ? "ok" : python.reason, "python-engine");
  assert.equal(lineageAccess(store, { AO_ENGINE: "python" }).ok, false);
});

void test("a first-time or re-closed root keeps its default lineage id", (t) => {
  const store = openTemp(t);
  recordPrLineage(store, {
    repo: OTHER_REPO,
    prRef: "pr:41",
    lineageId: `${REPO}#pr:10`,
    depth: 0,
    closedHeadSha: oid("7"),
    prodFiles: FILES,
    prodLoc: 100,
    linkedIssues: [],
    nowMs: 100,
  });
  close(store, "pr:50", oid("5"), ["other/x.ts"]);
  assert.equal(close(store, "pr:10", oid("1")).lineageId, `${REPO}#pr:10`);
  assert.equal(close(store, "pr:10", oid("2")).lineageId, `${REPO}#pr:10`);
});

void test("malformed or ambiguous observations refuse only their own path", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  close(store, "pr:10", oid("1"));
  const child = begin(ok, "pr:11");
  const long = `${oid("a")}0`;
  const prefixed = `z${oid("a")}`;
  const longFp = `${FP}0`;
  const stored: [string, string, string][] = [
    ["pkg/long.ts", long, FP],
    ["pkg/prefixed.ts", prefixed, FP],
    ["pkg/fp.ts", oid("a"), longFp],
    ...["pkg/a.ts", "pkg/first.ts", "pkg/last.ts", "pkg/array.ts"].map(
      (path): [string, string, string] => [path, oid("a"), FP],
    ),
  ];
  for (const [path, blobSha, depsFingerprint] of stored)
    recordCertifiedBlob(store, {
      repo: REPO,
      prRef: "pr:10",
      path,
      blobSha,
      depsFingerprint,
      verifiedHeadSha: oid("1"),
      createdAtMs: 500,
    });
  const seen = (path: string, blobSha = oid("a"), depsFingerprint = FP) => ({
    path,
    blobSha,
    depsFingerprint,
  });
  const nested = ["pkg/a.ts"] as unknown as string;
  const refusedPaths = [
    nested,
    "pkg/long.ts",
    "pkg/prefixed.ts",
    "pkg/fp.ts",
    "pkg/first.ts",
    "pkg/last.ts",
    "pkg/array.ts",
  ];
  const result = collapseCertifiedBlobs(ok, {
    repo: REPO,
    prRef: "pr:11",
    start: child,
    paths: ["pkg/a.ts", ...refusedPaths, "pkg/a.ts"],
    observed: [
      seen("pkg/a.ts"),
      seen("pkg/long.ts", long),
      seen("pkg/prefixed.ts", prefixed),
      seen("pkg/fp.ts", oid("a"), longFp),
      seen("pkg/first.ts"),
      seen("pkg/first.ts", oid("c")),
      seen("pkg/last.ts", oid("c")),
      seen("pkg/last.ts"),
      seen("pkg/array.ts", [oid("a")] as unknown as string),
      seen(["pkg/a.ts"] as unknown as string),
      null as unknown as ObservedBlob,
    ],
  });
  assert.deepEqual(result.certified, ["pkg/a.ts", "pkg/a.ts"]);
  assert.deepEqual(result.uncertified, refusedPaths);
  assert.equal(result.reason, undefined);
  assert.throws(() => close(store, "pr:12", long), RangeError);
});

void test("the Scope Ratchet needs an integer lineage depth", () => {
  assert.deepEqual(applyScopeRatchet({ other: 1 }, {}), { other: 1 });
  for (const lineageDepth of [1.5, Number.POSITIVE_INFINITY, Number.NaN])
    assert.deepEqual(applyScopeRatchet({ other: 1 }, { lineageDepth }), { other: 1 });
});
