import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import {
  deadlines,
  deleteRemoteBranch,
  fetchBaseAndHeads,
  isAncestor,
  pushAtomicLand,
  pushCandidate,
  redact,
} from "./git-ops.ts";
import {
  batchWriter,
  clearWalCas,
  heldBatches,
  idleWal,
  readWal,
  reconcileWal,
  writeWalCas,
  type ActiveWal,
  type ProbeSlot,
  type ProbingWal,
  type QueueWal,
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
  assert.equal(stored?.version === 1 && stored.batchId !== null && stored.attempt, 2);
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

void test("lands main and then deletes the candidate branch", (t) => {
  const { repo, base, candidate, remoteRef } = fixture(t);
  pushCandidate(repo, "origin", candidate, "land/b1");
  assert.equal(remoteRef("refs/heads/land/b1"), candidate);
  pushAtomicLand(repo, "origin", candidate, base, "main", "land/b1");
  assert.equal(remoteRef("refs/heads/main"), candidate);
  assert.equal(remoteRef("refs/heads/land/b1"), "");
  deleteRemoteBranch(repo, "origin", "land/b1");
});

void test("leaves both refs untouched when main moved concurrently", (t) => {
  const { run, repo, clone, commit, base, candidate, remoteRef } = fixture(t);
  pushCandidate(repo, "origin", candidate, "land/b1");
  const other = clone("two");
  const moved = commit(other, "outside");
  run(other, "push", "-q", "origin", "main");
  assert.throws(() => pushAtomicLand(repo, "origin", candidate, base, "main", "land/b1"));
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
  const partial = { ...wal, batchId: null } as unknown as ActiveWal;
  assert.throws(() => writeWalCas(repo, "origin", partial, idle), /invalid/u);
});

void test("refuses to land when main advanced inside the candidate history", (t) => {
  const { run, repo, commit, base, candidate, remoteRef } = fixture(t);
  const tip = commit(repo, "second");
  pushCandidate(repo, "origin", tip, "land/b1");
  run(repo, "push", "-q", "origin", `${candidate}:refs/heads/main`);
  const land = (sha: string, expected: string) =>
    pushAtomicLand(repo, "origin", sha, expected, "main", "land/b1");
  assert.throws(() => land(tip, base), /stale info|rejected/u);
  assert.equal(remoteRef("refs/heads/main"), candidate);
  assert.equal(remoteRef("refs/heads/land/b1"), tip);
  assert.throws(() => land(base, tip), /not a new descendant/u);
  assert.throws(() => land(tip, "main"), /not a new descendant/u);
  assert.throws(() => land(candidate, candidate), /not a new descendant/u);
  assert.equal(remoteRef("refs/heads/land/b1"), tip);
  run(repo, "push", "-qf", "origin", `${base}:refs/heads/main`);
  land(tip, base);
  assert.equal(remoteRef("refs/heads/main"), tip);
  assert.equal(remoteRef("refs/heads/land/b1"), "");
});

void test("keeps the candidate branch when main already sits at the candidate", (t) => {
  const { run, repo, commit, base, remoteRef } = fixture(t);
  const tip = commit(repo, "second");
  pushCandidate(repo, "origin", tip, "land/b1");
  run(repo, "push", "-q", "origin", `${tip}:refs/heads/main`);
  assert.throws(
    () => pushAtomicLand(repo, "origin", tip, base, "main", "land/b1"),
    /not moved by this push/u,
  );
  assert.equal(remoteRef("refs/heads/main"), tip);
  assert.equal(remoteRef("refs/heads/land/b1"), tip);
});

for (const [rival, error] of [
  ["another commit", /stale info|rejected|cannot lock/u],
  ["the candidate itself", /not moved by this push/u],
] as const)
  void test(`keeps the candidate branch when main moves to ${rival} during the push`, (t) => {
    const { run, repo, commit, base, candidate, remoteRef } = fixture(t);
    const tip = commit(repo, "second");
    pushCandidate(repo, "origin", tip, "land/b1");
    pushCandidate(repo, "origin", candidate, "side");
    const moved = rival === "another commit" ? candidate : tip;
    const bare = join(repo, "..", "remote.git");
    const race = `git -C '${bare}' update-ref refs/heads/main ${moved} && git receive-pack`;
    run(repo, "config", "remote.origin.receivepack", race);
    assert.throws(() => pushAtomicLand(repo, "origin", tip, base, "main", "land/b1"), error);
    assert.equal(remoteRef("refs/heads/main"), moved);
    assert.equal(remoteRef("refs/heads/land/b1"), tip);
  });

void test("never exposes URL credentials from a failed git command", (t) => {
  const { repo, candidate } = fixture(t);
  assert.equal(redact("https://user:pa@ss@host/o/r@v1"), "https://***@host/o/r@v1");
  assert.equal(redact("Bearer abc.def github_pat_1A ghs_2B x-access-token:3C"), "*** *** *** ***");
  const url = "https://x-access-token:SYNTH_SECRET_999@127.0.0.1:1/repo.git";
  assert.throws(
    () => pushCandidate(repo, url, candidate, "land/b1"),
    (error: Error) => {
      const exposed = JSON.stringify([error.message, error.stack, Object.entries(error)]);
      assert.ok(!exposed.includes("SYNTH_SECRET_999"), exposed);
      return /\*\*\*@127\.0\.0\.1/u.test(error.message);
    },
  );
});

void test("refuses to reconcile in a shallow clone", (t) => {
  const { run, repo, commit, candidate, wal } = fixture(t);
  const tip = commit(repo, "tip");
  run(repo, "push", "-q", "origin", "main");
  assert.equal(reconcileWal(repo, tip, wal).kind, "already-landed");
  const shallow = join(repo, "..", "shallow");
  const origin = pathToFileURL(join(repo, "..", "remote.git")).href;
  run(repo, "clone", "-q", "--depth=1", origin, shallow);
  assert.equal(wal.candidateSha, candidate);
  assert.throws(() => reconcileWal(shallow, tip, wal), /shallow repository/u);
});

void test("rejects WAL state outside the schema", (t) => {
  const { repo, wal, remoteRef } = fixture(t);
  const [first] = wal.pulls;
  const invalid: unknown[] = [
    { ...wal, tempBranch: "land/.." },
    { ...wal, tempBranch: "land/x.lock" },
    { ...wal, tempBranch: "land/x." },
    { ...wal, tempBranch: ["land/b1"] },
    { ...wal, batchId: "" },
    { ...wal, pulls: [{ ...first, number: 0 }] },
    { ...wal, pulls: [{ ...first, originalBase: 123 }] },
    { ...wal, pulls: [{ ...first, external: "yes" }] },
    { ...wal, pulls: [null] },
    { ...wal, validationRunId: null },
    { ...wal, requeueCounts: JSON.parse('{"__proto__": 1}') as unknown },
    { ...wal, requeueCounts: { constructor: 1 } },
    { ...wal, requeueCounts: [1] },
    { ...idleWal(wal), baseSha: wal.baseSha },
    { ...idleWal(wal), pulls: wal.pulls },
  ];
  for (const state of invalid)
    assert.throws(
      () => writeWalCas(repo, "origin", state as ActiveWal, null),
      /invalid/u,
      JSON.stringify(state),
    );
  assert.equal(remoteRef("refs/ao-queue/state"), "");
  const valid = { ...wal, requeueCounts: { [`1:${wal.candidateSha}`]: 0 } };
  writeWalCas(repo, "origin", valid, null);
  assert.deepEqual(readWal(repo, "origin").wal, valid);
});

const probing = (wal: ActiveWal): ProbingWal => {
  const { requeueCounts, updatedAt, version, ...batch } = wal;
  assert.equal(version, 1);
  const slot = (lane: 0 | 1): ProbeSlot => {
    const batchId = `b${lane}`;
    return { ...batch, lane, batchId, tempBranch: `land/${batchId}`, validationRunId: 7 };
  };
  return { version: 2, probes: [slot(0), slot(1)], requeueCounts, updatedAt };
};

void test("stores one or two probes as version 2 and returns to version 1 when idle", (t) => {
  const { repo, wal } = fixture(t);
  const requeueCounts = { [`1:${wal.candidateSha}`]: 2 };
  const pendingBisect = { pulls: [8, 9], depth: 4 };
  const both = { ...probing({ ...wal, requeueCounts }), pendingBisect };
  let ref = writeWalCas(repo, "origin", both, null);
  assert.deepEqual(readWal(repo, "origin").wal, both);
  const [left, right] = heldBatches(both);
  assert.ok(left && right);
  assert.deepEqual([left.own.lane, right.own.lane], [0, 1]);
  assert.deepEqual(left.wal.requeueCounts, requeueCounts);
  const one = batchWriter(repo, "origin", left.own)(idleWal(left.wal), ref);
  assert.deepEqual(one.wal.version === 2 && one.wal.probes, [both.probes[1]]);
  assert.deepEqual(one.wal.version === 2 && one.wal.pendingBisect, pendingBisect);
  const [last] = heldBatches(readWal(repo, "origin").wal);
  assert.ok(last);
  const changed = batchWriter(
    repo,
    "origin",
    last.own,
  )({ ...last.wal, infraRetries: 1 }, one.refSha);
  assert.deepEqual(changed.wal.version === 2 && changed.wal.probes, [
    { ...both.probes[1], infraRetries: 1 },
  ]);
  ref = batchWriter(repo, "origin", last.own)(idleWal(last.wal), changed.refSha).refSha;
  const idle = readWal(repo, "origin");
  assert.deepEqual([idle.refSha, idle.wal?.version, idle.wal?.batchId], [ref, 1, null]);
  assert.deepEqual(idle.wal?.requeueCounts, requeueCounts);
  assert.ok(!("pendingBisect" in idle.wal));
});

void test("rejects a version 2 WAL outside the schema", (t) => {
  const { repo, wal, remoteRef } = fixture(t);
  const valid = probing(wal);
  const [left, right] = valid.probes;
  assert.ok(left && right);
  const third = { ...left, batchId: "b3", tempBranch: "land/b3" };
  const slots: unknown[] = [
    [],
    [left, { ...right, lane: 0 }],
    [left, { ...right, batchId: left.batchId }],
    [left, right, third],
    [{ ...left, lane: 2 }],
    [{ ...left, lane: "0" }],
    [{ ...left, lane: undefined }],
    [{ ...left, baseSha: "main" }],
    [{ ...left, candidateSha: null }],
    [{ ...left, tempBranch: "main" }],
    [{ ...left, batchId: null }],
    [{ ...left, attempt: -1 }],
    [{ ...left, infraRetries: "0" }],
    [{ ...left, validationRunId: null }],
    [{ ...left, notBeforeMs: -1 }],
    [{ ...left, pulls: [] }],
    [{ ...left, pulls: {} }],
    [{ ...left, pulls: [null] }],
    [null],
    { length: 1, 0: left },
  ];
  const invalid: unknown[] = [
    ...slots.map((probes) => ({ ...valid, probes })),
    ...[
      null,
      [],
      {},
      { pulls: [1] },
      { depth: 1 },
      { pulls: [], depth: 1 },
      { pulls: 1, depth: 1 },
      { pulls: [1, 1], depth: 1 },
      { pulls: [0], depth: 1 },
      { pulls: [1.5], depth: 1 },
      { pulls: ["1"], depth: 1 },
      { pulls: [1], depth: 0 },
      { pulls: [1], depth: 6 },
      { pulls: [1], depth: 1.5 },
      { pulls: [1], depth: "1" },
    ].map((pendingBisect) => ({ ...valid, pendingBisect })),
    { ...valid, version: 3 },
    { ...valid, version: 1 },
    { ...valid, batchId: null },
    { ...valid, updatedAt: null },
    { ...valid, requeueCounts: { x: 1 } },
    { ...wal, version: 2 },
  ];
  for (const state of invalid)
    assert.throws(
      () => writeWalCas(repo, "origin", state as QueueWal, null),
      /invalid refs\/ao-queue\/state/u,
      JSON.stringify(state),
    );
  assert.equal(remoteRef("refs/ao-queue/state"), "");
});

void test("calls no API for a lookalike origin", (t) => {
  const { run, repo } = fixture(t);
  const stub = "globalThis.fetch=async()=>{process.stderr.write('API CALL');process.exit(9)}";
  const env: NodeJS.ProcessEnv = { ...process.env, GH_TOKEN: "synthetic" };
  delete env["GITHUB_REPOSITORY"];
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  for (const origin of [
    "https://mirror-github.com/o/r.git",
    "https://mirror.example?tag@github.com/org/repo.git",
  ]) {
    run(repo, "remote", "set-url", "origin", origin);
    const result = spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${stub}`, cli, "withdraw", "1"],
      { cwd: repo, env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
    );
    assert.ok(!result.stderr.includes("API CALL"), result.stderr);
    assert.match(result.stderr, /set GITHUB_REPOSITORY/u);
    assert.equal(result.status, 2);
  }
});
