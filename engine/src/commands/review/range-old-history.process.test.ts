// Differential coverage for native and deferred historical range-diff shapes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { initHermeticGit } from "../../../tooling/git-hermetic.fixture.ts";
import {
  COMMIT_ENV,
  ORCH,
  ROOT,
  TEMP,
  implRow,
  makeRepo,
  makeSandbox,
  readRows,
  rebaseArgs,
  revRow,
  seed,
  snapshot,
} from "../../../tooling/parity/fixtures/review-text-history.fixture.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { LockMeter } from "./reviews-lock.ts";

function verifyHistoryParity(opts: {
  label: string;
  cwd: string;
  seedText: string;
  seedCount: number;
  argv: readonly string[];
  deferSubstr?: string;
  expectRc: number;
  expectOutSubstr: string;
}) {
  const [sbNoPy, sbCli, sbPy] = [
    makeSandbox(`${opts.label}-nopy`, opts.seedText),
    makeSandbox(`${opts.label}-cli`, opts.seedText),
    makeSandbox(`${opts.label}-py`, opts.seedText),
  ];
  const tail = (sb: ReturnType<typeof makeSandbox>) => [
    ...opts.argv,
    "--repo-dir",
    opts.cwd,
    "--ledger",
    sb.ledger,
    "--catalog",
    sb.catalog,
    "--now",
    "2026-12-25T10:00:00Z",
  ];
  const beforeFiles = snapshot(sbNoPy.home);
  const lockMeter = new LockMeter();
  const actual = runReviewRoundCommand(tail(sbNoPy), {
    cwd: opts.cwd,
    home: sbNoPy.home,
    env: { ...sbNoPy.env, AO_ALLOW_PYTHON: "0" },
    lockMeter,
  });
  const py = spawnSync("python3", ["-B", ORCH, "review-round", ...tail(sbPy)], {
    cwd: opts.cwd,
    env: { ...sbPy.env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  if (opts.deferSubstr === undefined) {
    assert.equal(py.status, opts.expectRc, py.stdout + py.stderr);
    assert.ok(py.stdout.includes(opts.expectOutSubstr), py.stdout);
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: py.status,
      stdout: py.stdout.replaceAll(sbPy.home, sbNoPy.home),
      stderr: py.stderr.replaceAll(sbPy.home, sbNoPy.home),
    });
    assert.deepEqual(readRows(sbNoPy.ledger), readRows(sbPy.ledger));
    return;
  }
  assert.equal(actual.status, "defer", `${opts.label}: ${JSON.stringify(actual)}`);
  assert.ok(actual.reason.includes(opts.deferSubstr), actual.reason);
  assert.equal(lockMeter.attempts, 0);
  assert.equal(readRows(sbNoPy.ledger).length, opts.seedCount, `${opts.label}: 0 rows written`);
  assert.deepEqual(snapshot(sbNoPy.home), beforeFiles, `${opts.label}: 0 lock/extra files`);

  assert.equal(readFileSync(sbNoPy.ledger, "utf8"), opts.seedText);
  const cli = spawnSync(
    process.execPath,
    [join(ROOT, "engine/src/cli.ts"), "review-round", ...tail(sbCli)],
    { cwd: opts.cwd, env: { ...sbCli.env, AO_ENGINE: "ts" }, encoding: "utf8" },
  );
  const norm = (text: string, sb: ReturnType<typeof makeSandbox>) =>
    text.replaceAll(sb.ledger, "<L>").replaceAll(sb.catalog, "<C>").replaceAll(sb.assets, "<A>");
  assert.equal(cli.status, opts.expectRc, `${opts.label} cli: ${cli.stdout}${cli.stderr}`);
  assert.equal(cli.status, py.status, `${opts.label}: rc mismatch`);
  assert.equal(norm(cli.stdout, sbCli), norm(py.stdout, sbPy), `${opts.label}: stdout mismatch`);
  assert.ok(cli.stdout.includes(opts.expectOutSubstr), cli.stdout);
  assert.deepEqual(readRows(sbCli.ledger), readRows(sbPy.ledger), `${opts.label}: ledger mismatch`);
}

void test("F9: latest exact review with dirty=true blocks --rebase-from", () => {
  const r = makeRepo(spawnSync, "f9-dirty");
  const ref = "feat-f9";
  const rows = [
    implRow(ref, r.base, r.head1),
    revRow(ref, "r1", r.base, r.head1),
    revRow(ref, "r2", r.base, r.head1, { dirty: true, ts: "2026-12-25T09:06:00+00:00" }),
    implRow(ref, r.newBase, r.rebased1),
  ];
  verifyHistoryParity({
    label: "f9-dirty-exact",
    cwd: r.cwd,
    seedText: seed(rows),
    seedCount: rows.length,
    argv: rebaseArgs(ref, r.newBase, r.rebased1, `${r.base}..${r.head1}`),
    expectRc: 1,
    expectOutSubstr: "current evidence is from a dirty tree",
  });
});

void test("F10: text-only carry with earlier findings holds natively", () => {
  const r = makeRepo(spawnSync, "f10-text-only", '{"text_only_paths":["notes.md"]}');
  const ref = "feat-f10";
  const finding = { result: "findings", finding_classes: { security: 1 } };

  // Case 1: finding on b..h1, notes.md-only commit b..h2 reviewed clean without --resolves -> Python rejects
  const rejRows = [
    implRow(ref, r.base, r.head2),
    revRow(ref, "r1", r.base, r.head1, finding),
    revRow(ref, "r2", r.base, r.head2, { ts: "2026-12-25T09:06:00+00:00" }),
    implRow(ref, r.newBase, r.rebased2),
  ];
  verifyHistoryParity({
    label: "f10-finding-blocks",
    cwd: r.cwd,
    seedText: seed(rejRows),
    seedCount: rejRows.length,
    argv: rebaseArgs(ref, r.newBase, r.rebased2, `${r.base}..${r.head2}`),
    expectRc: 1,
    expectOutSubstr: "resolve all findings",
  });
});

void test("O18-3 interaction: --rebase-from --land and --delta-from --land defer pre-write with 0 rows written", () => {
  const r = makeRepo(spawnSync, "land-defer");
  const git = (...args: string[]) =>
    assert.equal(spawnSync("git", args, { cwd: r.cwd, env: COMMIT_ENV }).status, 0);
  git("remote", "add", "origin", "https://github.com/org/demo.git");
  git("update-ref", "refs/remotes/origin/main", r.base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const ref = "github.com/org/demo#42";
  const check = (label: string, argv: readonly string[], expectReason: string) => {
    const sb = makeSandbox(label, "");
    const beforeFiles = readdirSync(sb.cfg).sort();
    const landEnv: Record<string, string> = { ...sb.env };
    delete landEnv.GIT_CONFIG_GLOBAL;
    const res = runReviewRoundCommand(
      [
        ...argv,
        "--land",
        "--adapter",
        "/bin/true",
        "--repo-dir",
        r.cwd,
        "--ledger",
        sb.ledger,
        "--catalog",
        sb.catalog,
        "--now",
        "2026-12-25T10:00:00Z",
      ],
      { cwd: r.cwd, home: sb.home, env: { ...landEnv, AO_ALLOW_PYTHON: "0" } },
    );
    assert.equal(res.status, "defer", `${label}: ${JSON.stringify(res)}`);
    assert.equal(res.reason, expectReason);
    assert.equal(readRows(sb.ledger).length, 0, `${label}: 0 rows written`);
    assert.deepEqual(readdirSync(sb.cfg).sort(), beforeFiles, `${label}: 0 lock/extra files`);
  };
  check(
    "land-rebase",
    rebaseArgs(ref, r.newBase, r.rebased1, `${r.base}..${r.head1}`),
    "--rebase-from --land",
  );
  check(
    "land-delta",
    [
      "--ref",
      ref,
      "--run-id",
      "rx",
      "--result",
      "clean",
      "--base",
      r.base,
      "--head",
      r.head2,
      "--delta-from",
      r.head1,
      "--implementer",
      "impl-a",
      "--reviewer",
      "p2:rev-b@high",
      "--evidence",
      "evx",
    ],
    "--delta-from --land",
  );
});

function makeChainRepo(name: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const commit = (file: string, content: string, msg: string) => {
    writeFileSync(join(cwd, file), content);
    git("add", file);
    git("commit", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  initHermeticGit(cwd, { args: ["-b", "main"], env: COMMIT_ENV });
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(cwd, "app.ts"), "export const v = 0;\n");
  writeFileSync(join(cwd, "other.ts"), "export const o = 0;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const h1 = commit("app.ts", "export const v = 1;\n", "c1");
  const h2 = commit("app.ts", "export const v = 2;\n", "c2");
  const h3 = commit("app.ts", "export const v = 3;\n", "c3");
  const h4 = commit("app.ts", "export const v = 4;\n", "c4");
  git("checkout", "-b", "rebased", base);
  const newBase = commit("other.ts", "export const o = 1;\n", "main-advance");
  commit("app.ts", "export const v = 1;\n", "c1-r");
  commit("app.ts", "export const v = 2;\n", "c2-r");
  const r3 = commit("app.ts", "export const v = 3;\n", "c3-r");
  const r4 = commit("app.ts", "export const v = 4;\n", "c4-r");
  return { cwd, base, h1, h2, h3, h4, newBase, r3, r4 };
}

void test("R1 F1: inherited multi-hop delta resolution defers pre-lock and matches Python (unreceipted reject + receipted accept)", () => {
  const r = makeChainRepo("r1-f1-chain");
  const ref = "feat-r1-f1";
  const finding = { result: "findings", finding_classes: { security: 1 } };
  const baseRows = [
    implRow(ref, r.base, r.h3),
    revRow(ref, "r1", r.base, r.h1, finding),
    revRow(ref, "r2", r.base, r.h2, {
      delta_from: r.h1,
      resolves: ["r1"],
      ts: "2026-12-25T09:06:00+00:00",
    }),
    revRow(ref, "r3", r.base, r.h3, { delta_from: r.h2, ts: "2026-12-25T09:07:00+00:00" }),
    implRow(ref, r.newBase, r.r3),
  ];
  verifyHistoryParity({
    label: "r1-f1-unreceipted",
    cwd: r.cwd,
    seedText: seed(baseRows),
    seedCount: baseRows.length,
    argv: rebaseArgs(ref, r.newBase, r.r3, `${r.base}..${r.h3}`),
    deferSubstr: "complex historical rebase-from",
    expectRc: 1,
    expectOutSubstr: "r1",
  });
  const receipted = [implRow(ref, r.base, r.h2), ...baseRows];
  verifyHistoryParity({
    label: "r1-f1-receipted",
    cwd: r.cwd,
    seedText: seed(receipted),
    seedCount: receipted.length,
    argv: rebaseArgs(ref, r.newBase, r.r3, `${r.base}..${r.h3}`),
    deferSubstr: "complex historical rebase-from",
    expectRc: 0,
    expectOutSubstr: "action: review complete",
  });
});

void test("R1 F2: nested resolution inside wide delta defers pre-lock and matches Python", () => {
  const r = makeChainRepo("r1-f2-nested");
  const ref = "feat-r1-f2";
  const finding = { result: "findings", finding_classes: { security: 1 } };
  const rows = [
    implRow(ref, r.base, r.h3),
    implRow(ref, r.base, r.h4),
    revRow(ref, "r0", r.base, r.h1),
    revRow(ref, "r1", r.base, r.h2, { ...finding, ts: "2026-12-25T09:06:00+00:00" }),
    revRow(ref, "r2", r.base, r.h3, {
      delta_from: r.h2,
      resolves: ["r1"],
      ts: "2026-12-25T09:07:00+00:00",
    }),
    revRow(ref, "r3", r.base, r.h4, { delta_from: r.h1, ts: "2026-12-25T09:08:00+00:00" }),
    implRow(ref, r.newBase, r.r4),
  ];
  verifyHistoryParity({
    label: "r1-f2-nested",
    cwd: r.cwd,
    seedText: seed(rows),
    seedCount: rows.length,
    argv: rebaseArgs(ref, r.newBase, r.r4, `${r.base}..${r.h4}`),
    deferSubstr: "complex historical rebase-from",
    expectRc: 0,
    expectOutSubstr: "action: review complete",
  });
});

void test("#3033 F4: later delta must not expand an earlier review's coverage", () => {
  const r = makeChainRepo("late-delta");
  const ref = "late-delta";
  const rows = [
    implRow(ref, r.base, r.h1),
    implRow(ref, r.base, r.h2),
    implRow(ref, r.base, r.h3),
    implRow(ref, r.newBase, r.r3),
    revRow(ref, "r1", r.base, r.h1, { result: "findings", finding_classes: { security: 1 } }),
    revRow(ref, "r2", r.base, r.h2, { ts: "2026-12-25T09:06:00+00:00" }),
    revRow(ref, "r3", r.base, r.h3, { delta_from: r.h2, ts: "2026-12-25T09:07:00+00:00" }),
    revRow(ref, "r4", r.base, r.h2, { delta_from: r.h1, ts: "2026-12-25T09:08:00+00:00" }),
  ];
  for (const history of [rows.slice(0, -1), rows]) {
    verifyHistoryParity({
      label: `f4-late-delta-${history.length}`,
      cwd: r.cwd,
      seedText: seed(history),
      seedCount: history.length,
      argv: rebaseArgs(ref, r.newBase, r.r3, `${r.base}..${r.h3}`),
      deferSubstr: "complex historical rebase-from",
      expectRc: 0,
      expectOutSubstr: "action: review complete",
    });
  }
});

for (const [label, extra] of [
  ["follow-up", { finding_classes: { "follow-up": 1 } }],
  ["security", { finding_classes: { security: 1 } }],
  ["redesign", { carb_decision: "redesign-required" }],
] as const) {
  void test(`#3036 F1: clean review with ${label} still blocks rebase`, () => {
    const ref = `clean-${label}`;
    const r = makeRepo(spawnSync, ref, '{"block_followups_before_cap":true}');
    const rows = [
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1, extra),
      implRow(ref, r.newBase, r.rebased1),
    ];
    verifyHistoryParity({
      label: ref,
      cwd: r.cwd,
      seedText: seed(rows),
      seedCount: rows.length,
      argv: rebaseArgs(ref, r.newBase, r.rebased1, `${r.base}..${r.head1}`),
      expectRc: 1,
      expectOutSubstr: "resolve all findings",
    });
  });
}

void test("#3036 F2: equivalent review qualifies before an exact implementer-run review", () => {
  const ref = "mixed-history";
  const r = makeRepo(spawnSync, ref);
  const { git } = r;
  git("checkout", "-b", "next", r.newBase);
  writeFileSync(join(r.cwd, "other.ts"), "export const o = 3;\n");
  git("commit", "-am", "advance again");
  const base = git("rev-parse", "HEAD");
  git("cherry-pick", r.rebased1);
  const head = git("rev-parse", "HEAD");
  const rows = [
    implRow(ref, r.base, r.head1),
    revRow(ref, "r1", r.base, r.head1),
    implRow(ref, r.newBase, r.rebased1),
    { ...implRow(ref, r.newBase, r.rebased1), event: "complete", run_id: "r2" },
    revRow(ref, "r2", r.newBase, r.rebased1, { ts: "2026-12-25T09:06:00+00:00" }),
    implRow(ref, base, head),
  ];
  verifyHistoryParity({
    label: ref,
    cwd: r.cwd,
    seedText: seed(rows),
    seedCount: rows.length,
    argv: rebaseArgs(ref, base, head, `${r.newBase}..${r.rebased1}`),
    deferSubstr: "non-exact historical rebase-from",
    expectRc: 0,
    expectOutSubstr: "action: review complete",
  });
});
