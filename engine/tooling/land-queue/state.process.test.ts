import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  deadlines,
  deleteRemoteBranch,
  fetchBaseAndHeads,
  isAncestor,
  pushAtomicLand,
  pushCandidate,
} from "./git-ops.ts";
import {
  clearWalCas,
  idleWal,
  readWal,
  reconcileWal,
  writeWalCas,
  type ActiveWal,
} from "./state.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "land-queue-io-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.test",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.test",
      },
    }).trim();
  const bare = join(root, "remote.git");
  run(root, "init", "-q", "--bare", "-b", "main", bare);
  const clone = (name: string) => {
    run(root, "clone", "-q", bare, name);
    return join(root, name);
  };
  const repo = clone("one");
  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), `${file}\n`);
    run(cwd, "add", file);
    run(cwd, "-c", "commit.gpgsign=false", "commit", "-qm", file);
    return run(cwd, "rev-parse", "HEAD");
  };
  run(repo, "checkout", "-qb", "main");
  const base = commit(repo, "base");
  run(repo, "push", "-q", "origin", "main");
  const candidate = commit(repo, "candidate");
  const remoteRef = (ref: string) => run(bare, "for-each-ref", "--format=%(objectname)", ref);
  const wal: ActiveWal = {
    version: 1,
    batchId: "b1",
    baseSha: base,
    candidateSha: candidate,
    tempBranch: "land/b1",
    pulls: [
      { number: 1, headSha: candidate, originalBase: "main", retargeted: false },
      { number: 2, headSha: candidate, originalBase: "branch-1", retargeted: true },
    ],
    attempt: 1,
    infraRetries: 0,
    requeueCounts: {},
    updatedAt: 1,
  };
  return { run, repo, clone, commit, base, candidate, remoteRef, wal };
}

void test("creates, updates and clears the WAL with compare-and-swap", (t) => {
  const { repo, clone, remoteRef, wal } = fixture(t);
  const other = clone("two");
  assert.deepEqual(readWal(repo, "origin"), { wal: null, refSha: null });
  const first = writeWalCas(repo, "origin", wal, null);
  assert.deepEqual(readWal(other, "origin"), { wal, refSha: first });
  assert.throws(() => writeWalCas(other, "origin", { ...wal, attempt: 9 }, null));
  const second = writeWalCas(other, "origin", { ...wal, attempt: 2 }, first);
  assert.throws(() => writeWalCas(repo, "origin", { ...wal, attempt: 3 }, first));
  assert.throws(() => clearWalCas(repo, "origin", first));
  assert.equal(remoteRef("refs/ao-queue/state"), second);
  const stored = readWal(repo, "origin").wal;
  assert.equal(stored?.batchId !== null && stored?.attempt, 2);
  assert.equal(remoteRef("refs/heads/main"), wal.baseSha);
  clearWalCas(repo, "origin", second);
  assert.equal(remoteRef("refs/ao-queue/state"), "");
});

void test("fails closed on a malformed WAL", (t) => {
  const { run, repo, wal } = fixture(t);
  assert.throws(
    () => writeWalCas(repo, "origin", { ...wal, tempBranch: "main" }, null),
    /invalid/u,
  );
  writeFileSync(join(repo, "state.json"), "{");
  run(repo, "add", "state.json");
  run(repo, "-c", "commit.gpgsign=false", "commit", "-qm", "bad");
  run(repo, "push", "-q", "origin", "HEAD:refs/ao-queue/state");
  assert.throws(() => readWal(repo, "origin"), SyntaxError);
});

void test("reconciles the three crash states", (t) => {
  const { run, repo, commit, base, candidate, wal } = fixture(t);
  assert.equal(reconcileWal(repo, base, wal).kind, "resume-batch");
  assert.equal(reconcileWal(repo, candidate, wal).kind, "already-landed");
  run(repo, "checkout", "-q", base);
  const moved = commit(repo, "outside");
  const result = reconcileWal(repo, moved, wal);
  assert.equal(result.kind, "base-moved");
  assert.deepEqual("retargetsToRestore" in result && result.retargetsToRestore, [wal.pulls[1]]);
  const unknown = { ...wal, candidateSha: "c".repeat(40) };
  assert.equal(reconcileWal(repo, moved, unknown).kind, "base-moved");
  assert.throws(() => reconcileWal(repo, "d".repeat(40), wal), /not fetched/u);
  assert.throws(() => isAncestor(repo, "d".repeat(40), base));
});

void test("lands atomically and deletes the candidate branch", (t) => {
  const { repo, candidate, remoteRef } = fixture(t);
  pushCandidate(repo, "origin", candidate, "land/b1");
  assert.equal(remoteRef("refs/heads/land/b1"), candidate);
  pushAtomicLand(repo, "origin", candidate, "main", "land/b1");
  assert.equal(remoteRef("refs/heads/main"), candidate);
  assert.equal(remoteRef("refs/heads/land/b1"), "");
  deleteRemoteBranch(repo, "origin", "land/b1");
});

void test("leaves both refs untouched when main moved concurrently", (t) => {
  const { run, repo, clone, commit, candidate, remoteRef } = fixture(t);
  pushCandidate(repo, "origin", candidate, "land/b1");
  const other = clone("two");
  const moved = commit(other, "outside");
  run(other, "push", "-q", "origin", "main");
  assert.throws(() => pushAtomicLand(repo, "origin", candidate, "main", "land/b1"));
  assert.equal(remoteRef("refs/heads/main"), moved);
  assert.equal(remoteRef("refs/heads/land/b1"), candidate);
  deleteRemoteBranch(repo, "origin", "land/b1");
  assert.equal(remoteRef("refs/heads/land/b1"), "");
});

void test("fetches the new base and queued heads before planning", (t) => {
  const { run, repo, clone, commit, base } = fixture(t);
  const other = clone("two");
  run(other, "checkout", "-qb", "feature");
  const head = commit(other, "feature");
  run(other, "push", "-q", "origin", "feature");
  run(other, "checkout", "-q", "main");
  const tip = commit(other, "advance");
  run(other, "push", "-q", "origin", "main");
  assert.equal(fetchBaseAndHeads(repo, "origin", "main", [head]), tip);
  assert.ok(isAncestor(repo, base, head));
  assert.throws(() => fetchBaseAndHeads(repo, "origin", "main", ["e".repeat(40)]));
});

void test("bounds pushes with the configurable deadline", (t) => {
  const { repo, candidate } = fixture(t);
  const { pushMs } = deadlines;
  t.after(() => Object.assign(deadlines, { pushMs }));
  deadlines.pushMs = 1;
  assert.throws(() => pushCandidate(repo, "origin", candidate, "land/b1"), /ETIMEDOUT/u);
});

void test("keeps requeue counts when a finished batch goes idle and into the next", (t) => {
  const { repo, wal } = fixture(t);
  const requeueCounts = { [`1:${wal.candidateSha}`]: 2 };
  const first = writeWalCas(repo, "origin", { ...wal, requeueCounts }, null);
  const idle = writeWalCas(repo, "origin", idleWal({ ...wal, requeueCounts }), first);
  const read = readWal(repo, "origin");
  assert.equal(read.refSha, idle);
  assert.equal(read.wal?.batchId, null);
  assert.deepEqual(read.wal.requeueCounts, requeueCounts);
  writeWalCas(repo, "origin", { ...wal, requeueCounts: read.wal.requeueCounts }, idle);
  assert.deepEqual(readWal(repo, "origin").wal?.requeueCounts, requeueCounts);
  const partial = { ...wal, batchId: null };
  assert.throws(() => writeWalCas(repo, "origin", partial, idle), /invalid/u);
});
