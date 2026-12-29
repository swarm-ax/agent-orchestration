// Core-RR2 Slice A: direct process tests for reviewedMergeSources, pendingMergeResolutions,
// fullReviewAfterTargetMerges, and their integration in emptyDeltaAction / validateResolutionRanges
// including reviewed merge-resolution rows, negative controls, and missing Git objects.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { runGit, spawnUtf8Exec } from "../../core/entry.ts";
import {
  fullReviewAfterTargetMerges,
  pendingMergeResolutions,
  reviewedMergeSources,
} from "./merge-resolution-sources.ts";
import { EvidenceError, rKey, type Options, type Row } from "./range-delta-git.ts";
import { emptyDeltaAction, validateResolutionRanges, type PairCtx } from "./range-diff-git.ts";

const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-rr2-mrs-hist-")));
after(() => rmSync(TEMP, { recursive: true, force: true, maxRetries: 3 }));

const GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  LC_ALL: "C.UTF-8",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_AUTHOR_DATE: "2026-12-20T00:00:00Z",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_COMMITTER_DATE: "2026-12-20T00:00:00Z",
};

const OPTS: Options = {
  max_rounds: 5,
  stop_on_regression: true,
  after_cap_blocking: ["regression-vs-base", "security", "data-loss"],
  block_followups_before_cap: false,
};

function buildRepo() {
  const cwd = join(TEMP, "repo");
  mkdirSync(cwd, { recursive: true });
  const tryGit = (...args: string[]) =>
    spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  const exec = (...args: string[]) => {
    const res = tryGit(...args);
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const commit = (files: Readonly<Record<string, string>>, msg: string) => {
    for (const [f, body] of Object.entries(files)) writeFileSync(join(cwd, f), body);
    exec("add", "-A");
    exec("commit", "-qm", msg);
    return exec("rev-parse", "HEAD");
  };
  const mergeAuto = (target: string, msg: string) => {
    exec("merge", "--no-ff", "-qm", msg, target);
    return exec("rev-parse", "HEAD");
  };
  const mergeConflict = (target: string, file: string, resolved: string, msg: string) => {
    assert.notEqual(tryGit("merge", "--no-ff", "-m", msg, target).status, 0);
    writeFileSync(join(cwd, file), resolved);
    exec("add", file);
    exec("commit", "--no-edit");
    return exec("rev-parse", "HEAD");
  };

  exec("init", "-q", "-b", "main", "--template=");
  const b0 = commit({ "app.ts": "v=1\n", "other.ts": "o=1\n", "shared.txt": "s0\n" }, "b0");
  const b1 = commit({ "other.ts": "o=2\n" }, "b1");
  const b2 = commit({ "other.ts": "o=3\n" }, "b2");
  const b3 = commit({ "other.ts": "o=4\n" }, "b3");

  exec("checkout", "-qb", "feat", b0);
  const h1 = commit({ "app.ts": "v=2\n" }, "h1");
  const m1 = mergeAuto(b1, "m1");
  exec("checkout", "-qb", "feat-m1-empty", m1);
  exec("commit", "--allow-empty", "-qm", "m1-empty");
  const m1Empty = exec("rev-parse", "HEAD");

  exec("checkout", "-qb", "feat-chain", m1);
  const m2 = mergeAuto(b2, "m2");
  exec("checkout", "-qb", "feat-m2-empty", m2);
  exec("commit", "--allow-empty", "-qm", "m2-empty");
  const m2Empty = exec("rev-parse", "HEAD");

  exec("checkout", "-qb", "feat-m1-nonlin", m1);
  const m1ThenM3 = mergeAuto(b3, "m1-then-m3");

  exec("checkout", "-qb", "main-conf", b0);
  const bConf = commit({ "shared.txt": "main\n" }, "bConf");
  exec("checkout", "-qb", "feat-conf", b0);
  const hConf1 = commit({ "shared.txt": "feat\n" }, "hConf1");
  const mConf = mergeConflict(bConf, "shared.txt", "resolved\n", "mConf");
  const mConfFix = commit({ "shared.txt": "resolved-fix\n" }, "mConf-fix");

  const git: PairCtx["git"] = (args, input) =>
    runGit(
      spawnUtf8Exec,
      ["--no-replace-objects", ...args],
      input ? { cwd, env: GIT_ENV, input } : { cwd, env: GIT_ENV },
    );
  const commandArgs: PairCtx["commandArgs"] = { cmd: "review-round", ref: "feat-unit" };
  const ctx: PairCtx = { git, repoDir: cwd, commandArgs };
  return {
    cwd,
    git,
    ctx,
    b0,
    b1,
    b2,
    b3,
    h1,
    m1,
    m1Empty,
    m2,
    m2Empty,
    m1ThenM3,
    bConf,
    hConf1,
    mConf,
    mConfFix,
  };
}

const fx = buildRepo();

const mergeRow = (
  oldBase: string,
  oldHead: string,
  base: string,
  head: string,
  extra: Row = {},
): Row => ({
  event: "review-round",
  repo: "demo",
  ref: "feat-unit",
  run_id: "rm",
  role: "reviewer",
  scope: "merge-resolution",
  old_base: oldBase,
  old_head: oldHead,
  base,
  head,
  dirty: false,
  result: "clean",
  ...extra,
});

const findingRow = (runId: string, base: string, head: string): Row => ({
  event: "review-round",
  repo: "demo",
  ref: "feat-unit",
  run_id: runId,
  role: "reviewer",
  base,
  head,
  dirty: false,
  result: "findings",
  finding_classes: { security: 1 },
});

void test("reviewedMergeSources follows single, chained, nonblocking, and cyclic merge-resolution rows", () => {
  const mr1 = mergeRow(fx.b0, fx.h1, fx.b1, fx.m1);
  const mr2 = mergeRow(fx.b1, fx.m1, fx.b2, fx.m2);

  const s1 = reviewedMergeSources(fx.git, [fx.b1, fx.m1Empty], [mr1], { options: OPTS });
  assert.ok(s1.has(rKey(fx.b0, fx.h1)));

  const s2 = reviewedMergeSources(fx.git, [fx.b2, fx.m2Empty], [mr1, mr2], { options: OPTS });
  assert.ok(s2.has(rKey(fx.b1, fx.m1)));
  assert.ok(s2.has(rKey(fx.b0, fx.h1)));

  const followUp = mergeRow(fx.b0, fx.h1, fx.b1, fx.m1, {
    result: "findings",
    finding_classes: { "follow-up": 1 },
  });
  assert.ok(
    reviewedMergeSources(fx.git, [fx.b1, fx.m1Empty], [followUp], { options: OPTS }).has(
      rKey(fx.b0, fx.h1),
    ),
  );
  assert.equal(reviewedMergeSources(fx.git, [fx.b1, fx.m1Empty], [followUp]).size, 0);
  assert.equal(
    reviewedMergeSources(fx.git, [fx.b1, fx.m1Empty], [followUp], {
      options: { ...OPTS, block_followups_before_cap: true },
    }).size,
    0,
  );

  const cyc1 = mergeRow(fx.b0, fx.h1, fx.b1, fx.m1);
  const cyc2 = mergeRow(fx.b1, fx.m1, fx.b0, fx.h1);
  const sc = reviewedMergeSources(fx.git, [fx.b1, fx.m1], [cyc1, cyc2], { options: OPTS });
  assert.ok(sc.has(rKey(fx.b0, fx.h1)));
  assert.ok(sc.has(rKey(fx.b1, fx.m1)));
});

void test("negative controls: invalid or unverified merge-resolution rows and non-linear tails are ignored", () => {
  const invalidRows: Row[] = [
    mergeRow(fx.b0, fx.h1, fx.b1, fx.m1, { dirty: true }),
    mergeRow(fx.b0, fx.h1, fx.b1, fx.m1, { unexecuted: ["tests"] }),
    mergeRow(fx.b0, fx.h1, fx.b1, fx.m1, { _implementer_run: true }),
    mergeRow(fx.b0, fx.h1, fx.b1, fx.m1, { result: "findings", finding_classes: { security: 1 } }),
    mergeRow(fx.b1, fx.h1, fx.b1, fx.m1),
    mergeRow(fx.b0, fx.h1, fx.b1, fx.m1, { delta_from: fx.h1 }),
    mergeRow(fx.b0, "not-a-sha", fx.b1, fx.m1),
    { ...mergeRow(fx.b0, fx.h1, fx.b1, fx.m1), scope: "range-diff" },
  ];
  for (const bad of invalidRows) {
    const out = reviewedMergeSources(fx.git, [fx.b1, fx.m1Empty], [bad], { options: OPTS });
    assert.equal(out.size, 0, `expected invalid row ignored: ${JSON.stringify(bad)}`);
  }

  const validMr1 = mergeRow(fx.b0, fx.h1, fx.b1, fx.m1);
  assert.equal(
    reviewedMergeSources(fx.git, [fx.b1, fx.m1ThenM3], [validMr1], { options: OPTS }).size,
    0,
  );
});

void test("emptyDeltaAction skips already-reviewed merge-resolution steps and emits only remaining ones", () => {
  const r1 = findingRow("r1", fx.b0, fx.h1);
  const mr1 = mergeRow(fx.b0, fx.h1, fx.b1, fx.m1);
  const mr2 = mergeRow(fx.b1, fx.m1, fx.b2, fx.m2);
  const curRow: Row = {
    repo: "demo",
    ref: "feat-unit",
    run_id: "r3",
    base: fx.b2,
    head: fx.m2Empty,
    delta_from: fx.m2,
  };

  const partial = emptyDeltaAction(fx.ctx, curRow, [[1, r1]], OPTS, [r1, mr1]);
  assert.ok(partial !== undefined);
  assert.ok(!partial.includes(`--merge-from ${fx.b0}..${fx.h1}`), partial);
  assert.ok(partial.includes(`--merge-from ${fx.b1}..${fx.m1}`), partial);
  assert.ok(partial.includes("--resolves r1"), partial);

  const complete = emptyDeltaAction(fx.ctx, curRow, [[1, r1]], OPTS, [r1, mr1, mr2]);
  assert.ok(complete !== undefined);
  assert.ok(!complete.includes("review the merge resolution with"), complete);
  assert.ok(complete.includes("--resolves r1"), complete);
});

void test("validateResolutionRanges admits conflict-merge fix when verified merge-resolution bridges it, rejects when invalid", () => {
  const r1 = findingRow("r1", fx.b0, fx.hConf1);
  const fullReview: Row = {
    repo: "demo",
    ref: "feat-unit",
    run_id: "r3",
    role: "reviewer",
    result: "clean",
    base: fx.bConf,
    head: fx.mConfFix,
    dirty: false,
  };
  const validMr = mergeRow(fx.b0, fx.hConf1, fx.bConf, fx.mConf);

  assert.doesNotThrow(() =>
    validateResolutionRanges(fx.ctx, fullReview, [[1, r1]], OPTS, [r1, validMr]),
  );

  const dirtyMr = mergeRow(fx.b0, fx.hConf1, fx.bConf, fx.mConf, { dirty: true });
  assert.throws(
    () => validateResolutionRanges(fx.ctx, fullReview, [[1, r1]], OPTS, [r1, dirtyMr]),
    (err: unknown) =>
      err instanceof EvidenceError &&
      err.message.includes("--resolves r1 is outside review r3's range"),
  );
});

void test("missing Git objects fail closed in fullReviewAfterTargetMerges and pendingMergeResolutions", () => {
  const missing = "f".repeat(40);
  assert.equal(
    fullReviewAfterTargetMerges(fx.git, fx.cwd, [missing, fx.h1], [fx.b1, fx.m1Empty]),
    false,
  );
  assert.equal(
    fullReviewAfterTargetMerges(fx.git, fx.cwd, [fx.b0, fx.h1], [fx.b1, missing]),
    false,
  );
  const pending = pendingMergeResolutions(
    fx.ctx,
    { repo: "demo", ref: "feat-unit" },
    [fx.b1, fx.m1Empty],
    [[missing, fx.h1]],
    [],
    OPTS,
  );
  assert.deepEqual(pending.steps, []);
  assert.equal(pending.covered.size, 0);
});
