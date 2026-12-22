import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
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
import { recordCertifiedBlob as recordStored } from "./lineage.ts";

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

/** A sealed-looking row written outside the protocol (the lineage.ts writer stores any text). */
function craft(store: StateStore, prRef: string, path: string, verifiedHeadSha: string) {
  recordStored(store, {
    repo: REPO,
    prRef,
    path,
    blobSha: oid("a"),
    depsFingerprint: FP,
    verifiedHeadSha,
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

void test("a number reused as the root of unrelated work inherits none of the old certifications", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  close(store, "pr:10", oid("1"));
  certify(store, "pr:11", "pkg/a.ts", oid("2"));
  close(store, "pr:11", oid("2"));

  close(store, "pr:10", oid("3"), NEW_WORK);
  const follower = begin(ok, "pr:12", NEW_WORK);
  assert.equal(follower.status === "lineage" ? follower.parent?.prRef : "", "pr:10");
  assert.deepEqual(carry(ok, "pr:12", "pkg/a.ts", follower).certified, []);
  // The old incarnation still continues through pr:11 and keeps its certification.
  assert.deepEqual(carry(ok, "pr:13", "pkg/a.ts", begin(ok, "pr:13")).certified, ["pkg/a.ts"]);
});

void test("locks and missing tables refuse every path with a reason", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  certify(store, "pr:10", "pkg/a.ts", oid("1"));
  close(store, "pr:10", oid("1"));
  const good = begin(ok, "pr:11");
  assert.deepEqual(carry(ok, "pr:11", "pkg/a.ts", good).certified, ["pkg/a.ts"]);

  const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
  const locked: StateReader = {
    ...store,
    read() {
      throw busy;
    },
  };
  const refused = carry(lineageAccess(locked, {}), "pr:11", "pkg/a.ts", good);
  assert.deepEqual(
    [refused.certified, refused.uncertified, refused.carried, refused.reason],
    [[], ["pkg/a.ts"], [], "state-store-error"],
  );
  assert.equal(refused.detail?.includes("database is locked"), true);

  store.db.exec("DROP TABLE certified_blobs");
  const missing = carry(ok, "pr:11", "pkg/a.ts", good);
  assert.deepEqual([missing.certified, missing.reason], [[], "state-store-error"]);
  assert.equal(missing.detail?.includes("no such table"), true);
});

void test("donor admission checks the lineage, the repo, and both join keys", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  close(store, "pr:10", oid("1"));
  const child = begin(ok, "pr:11");
  assert.equal(child.status === "lineage" ? child.parent?.prRef : "", "pr:10");
  const key = child.status === "lineage" ? child.lineageId : "";

  // Another lineage with its own parent chain cannot donate.
  certify(store, "pr:50", "pkg/x.ts", oid("5"));
  close(store, "pr:50", oid("5"), ["other/x.ts"]);
  assert.deepEqual(carry(ok, "pr:11", "pkg/x.ts", child).certified, []);

  // A PR that never closed, certified at the donor's closed head, is not in the lineage.
  craft(store, "pr:40", "pkg/y.ts", oid("1") + key);
  assert.deepEqual(carry(ok, "pr:11", "pkg/y.ts", child).certified, []);

  // Another repo's lineage row with the same key never vouches for this repo.
  recordPrLineage(store, {
    repo: OTHER_REPO,
    prRef: "pr:41",
    lineageId: key,
    depth: 1,
    closedHeadSha: oid("7"),
    prodFiles: FILES,
    prodLoc: 100,
    linkedIssues: [],
    nowMs: 100,
  });
  craft(store, "pr:41", "pkg/z.ts", oid("7") + key);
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
  certify(store, "pr:10", "pkg/a.ts", oid("1"));
  close(store, "pr:10", oid("1"));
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
  const pythonAccess = carry(python, "pr:11", "pkg/a.ts", live);
  assert.deepEqual([pythonAccess.certified, pythonAccess.reason], [[], "python-engine"]);
});

void test("malformed or ambiguous observations refuse only their own path", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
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
  close(store, "pr:10", oid("1"));
  const child = begin(ok, "pr:11");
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
});
