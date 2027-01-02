// #617 B7a P5 R1 regressions: F1 (repeated linked --resolves order), F2 (linked range-diff guard),
// F3 (Check #62/#64 pre-makedirs/pre-lock Defer), F4 (patchHold changed-base & non-ASCII parity).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { after, test } from "node:test";

import { refIdentity } from "../ledger/attempt.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import * as p5 from "./entry.ts";
import { runReviewRound, type ReviewOptions, type Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const join = (...parts: string[]) => parts.join("/").replaceAll("//", "/");
const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p5-r1-")));
after(() => rmSync(TEMP, { recursive: true, force: true, maxRetries: 3 }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const OPTS: ReviewOptions = {
  max_rounds: 3,
  stop_on_regression: true,
  block_followups_before_cap: false,
  after_cap_blocking: ["regression-vs-base", "security", "data-loss"],
};

function makeRepo(name: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(cwd, "a.ts"), "line1\nline2\n");
  writeFileSync(join(cwd, "b.ts"), "b1\n");
  writeFileSync(join(cwd, "ñandú.ts"), "n1\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "a.ts"), "pr-a\nline2\n");
  git("add", ".");
  git("commit", "-m", "c1");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "b.ts"), "b2\n");
  git("add", ".");
  git("commit", "-m", "c2");
  return { cwd, base, head, head2: git("rev-parse", "HEAD"), git };
}

function makeSandbox(name: string, assetsText = "preferences:\n  review:\n    max_rounds: 3\n") {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  writeFileSync(assets, assetsText);
  writeFileSync(ledger, "");
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-p5-r1",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { home, assets, ledger, env };
}

const parseNs = (argv: readonly string[], cwd: string, home: string): Row => {
  const res = parseReviewRound(["review-round", ...argv], { cwd, home });
  assert.equal(res.status, "ok", JSON.stringify(res));
  return res.namespace;
};
const runTs = (
  argv: readonly string[],
  cwd: string,
  sb: ReturnType<typeof makeSandbox>,
  extra: Partial<p5.NodeCapRoundOptions> = {},
  ledger = sb.ledger,
) => {
  const out: string[] = [];
  const ns = parseNs([...argv, "--repo-dir", cwd, "--ledger", ledger], cwd, sb.home);
  const rc = runReviewRound(
    ns,
    p5.nodeRoundCapPorts(ns, { env: sb.env, cwd, print: (l) => out.push(l), ...extra }),
  );
  return { rc, stdout: out.map((l) => `${l}\n`).join(""), out };
};
const runPy = (argv: readonly string[], cwd: string, sb: ReturnType<typeof makeSandbox>) => {
  const r = spawnSync(
    "python3",
    ["-B", ORCH, "review-round", ...argv, "--repo-dir", cwd, "--ledger", sb.ledger],
    { cwd, env: { ...sb.env, _AO_HANDED_OFF: "1" }, encoding: "utf8" },
  );
  return { rc: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
};

void test("F1: repeated round with linkedIssues is judged at original at-position and rejects later PR/issue targets", () => {
  const [repo, sbTs, sbPy] = [makeRepo("f1"), makeSandbox("f1-ts"), makeSandbox("f1-py")];
  const id = refIdentity("demo", "PR-1");
  const rows: Row[] = [
    {
      event: "review-round",
      repo: "demo",
      ref: "PR-1",
      run_id: "r0",
      role: "reviewer",
      result: "clean",
      base: repo.base,
      head: repo.head,
      dirty: false,
      evidence: ["ev0"],
      ts: "2026-12-25T09:00:00+00:00",
      ref_identity: id,
    },
    {
      event: "review-round",
      repo: "demo",
      ref: "PR-1",
      run_id: "r1-pr",
      role: "reviewer",
      result: "findings",
      finding_classes: { security: 1 },
      base: repo.base,
      head: repo.head,
      dirty: false,
      evidence: ["ev1"],
      ts: "2026-12-25T09:01:00+00:00",
      ref_identity: id,
    },
    {
      event: "review-round",
      repo: "demo",
      ref: "github.com/org/demo#77",
      run_id: "r1-iss",
      role: "reviewer",
      result: "findings",
      finding_classes: { security: 1 },
      base: repo.base,
      head: repo.head,
      dirty: false,
      evidence: ["ev-iss"],
      ts: "2026-12-25T09:02:00+00:00",
      ref_identity: {
        version: 1,
        kind: "forge",
        authority: "github.com",
        path: "org/demo",
        item_kind: "issue",
        item_id: "77",
      },
    },
    {
      event: "review-round",
      repo: "demo",
      ref: "PR-1",
      run_id: "r2",
      role: "reviewer",
      result: "clean",
      base: repo.base,
      head: repo.head,
      dirty: false,
      evidence: ["ev2"],
      ts: "2026-12-25T09:03:00+00:00",
      ref_identity: id,
    },
  ];
  const seed = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
  writeFileSync(sbTs.ledger, seed);
  writeFileSync(sbPy.ledger, seed);
  const linked = { linkedIssues: ["github.com/org/demo#77"] };

  const baseR0 =
    `--ref PR-1 --run-id r0 --result clean --base ${repo.base} --head ${repo.head} --evidence ev0 --now 2026-12-25T10:00:00Z`.split(
      " ",
    );
  const prArgs = [...baseR0, "--resolves", "r1-pr"];
  const [tsPr, pyPr] = [runTs(prArgs, repo.cwd, sbTs, linked), runPy(prArgs, repo.cwd, sbPy)];
  assert.deepEqual(
    [tsPr.rc, tsPr.stdout.replaceAll(sbTs.ledger, "<L>")],
    [1, pyPr.stdout.replaceAll(sbPy.ledger, "<L>")],
  );
  assert.ok(tsPr.stdout.includes("r1-pr was recorded after review r0; request a later review"));
  assert.equal(readFileSync(sbTs.ledger, "utf8"), seed);

  const issArgs = [...baseR0, "--resolves", "r1-iss"];
  const tsIss = runTs(issArgs, repo.cwd, sbTs, linked);
  assert.equal(tsIss.rc, 1);
  assert.ok(tsIss.stdout.includes("r1-iss was recorded after review r0; request a later review"));
  assert.equal(readFileSync(sbTs.ledger, "utf8"), seed);

  const okArgs =
    `--ref PR-1 --run-id r2 --result clean --base ${repo.base} --head ${repo.head} --evidence ev2 --resolves r1-iss --now 2026-12-25T10:01:00Z`.split(
      " ",
    );
  const tsOk = runTs(okArgs, repo.cwd, sbTs, linked);
  assert.equal(tsOk.rc, 0, tsOk.stdout);
});

void test("F2: linkedIssues with --rebase-from + --resolves or range-diff/merge-resolution never false-passes", () => {
  const [repo, sbTs, sbPy] = [makeRepo("f2"), makeSandbox("f2-ts"), makeSandbox("f2-py")];
  const r1: Row = {
    event: "review-round",
    repo: "demo",
    ref: "PR-2",
    run_id: "r1",
    role: "reviewer",
    result: "findings",
    finding_classes: { security: 1 },
    base: repo.base,
    head: repo.head,
    dirty: false,
    evidence: ["ev1"],
    ts: "2026-12-25T09:00:00+00:00",
    ref_identity: refIdentity("demo", "PR-2"),
  };
  const seed = `${JSON.stringify(r1)}\n`;
  writeFileSync(sbTs.ledger, seed);
  writeFileSync(sbPy.ledger, seed);

  const args =
    `--ref PR-2 --run-id r2 --result clean --base ${repo.base} --head ${repo.head2} --rebase-from ${repo.base}..${repo.head} --resolves r1 --evidence ev2 --now 2026-12-25T10:00:00Z`.split(
      " ",
    );
  const py = runPy(args, repo.cwd, sbPy);
  assert.equal(py.rc, 1, py.stdout);
  assert.ok(py.stdout.includes("covers only the range-diff; record a full review"), py.stdout);
  assert.equal(readFileSync(sbPy.ledger, "utf8"), seed);

  assert.throws(
    () => runTs(args, repo.cwd, sbTs, { linkedIssues: ["github.com/org/demo#77"] }),
    Defer,
  );
  assert.equal(readFileSync(sbTs.ledger, "utf8"), seed);
  assert.equal(existsSync(`${sbTs.ledger}.reviews.lock.sqlite`), false);

  const baseLinked = { pr: [{ at: 0, ref: "PR-2", row: r1 }], issues: [] };
  assert.throws(
    () =>
      p5.validateLinkedResolutions({
        turn: {
          ref: "PR-2",
          row: {
            run_id: "r2",
            result: "clean",
            scope: "range-diff",
            base: repo.base,
            head: repo.head,
          },
        },
        runs: ["r1"],
        linked: baseLinked,
        options: OPTS,
        retry: () => "retry",
      }),
    Defer,
  );
  assert.throws(
    () =>
      p5.validateLinkedResolutions({
        turn: {
          ref: "PR-2",
          row: { run_id: "r3", result: "clean", base: repo.base, head: repo.head },
        },
        runs: ["r1"],
        linked: {
          pr: [
            { at: 0, ref: "PR-2", row: r1 },
            { at: 1, ref: "PR-2", row: { ...r1, run_id: "rm", scope: "merge-resolution" } },
          ],
          issues: [],
        },
        options: OPTS,
        retry: () => "retry",
      }),
    Defer,
  );
});

void test("F3: Check #62/#64 unported flags and deferred --rebase-from defer before makedirs/lockfile and patch_id compare runs natively", () => {
  const [repo, sb] = [makeRepo("f3"), makeSandbox("f3")];
  const uncreatedCases: readonly [string, readonly string[]][] = [
    [
      "merge-from-land",
      `--ref PR-3 --run-id r1 --result clean --base ${repo.base} --head ${repo.head2} --merge-from ${repo.base}..${repo.head} --land --adapter github --evidence ev1`.split(
        " ",
      ),
    ],
    [
      "dirty",
      `--ref PR-3 --run-id r1 --result clean --base ${repo.base} --head ${repo.head2} --dirty --evidence ev1`.split(
        " ",
      ),
    ],
  ];
  for (const [label, argv] of uncreatedCases) {
    const missingDir = join(TEMP, `f3-missing-${label}`);
    const ledger = join(missingDir, "nested/ledger.jsonl");
    const out: string[] = [];
    const ns = parseNs([...argv, "--repo-dir", repo.cwd, "--ledger", ledger], repo.cwd, sb.home);
    assert.throws(
      () =>
        runReviewRound(
          ns,
          p5.nodeRoundCapPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => out.push(l) }),
        ),
      Defer,
      label,
    );
    assert.deepEqual(
      [out.length, existsSync(missingDir), existsSync(`${ledger}.reviews.lock.sqlite`)],
      [0, false, false],
      label,
    );
  }
  // Deferred --rebase-from with merge-resolution history leaves 0 output/writes/lockfiles (#3000)
  const mergeSb = makeSandbox("f3-rebase-merge-defer");
  const mergeSeed = `${JSON.stringify({
    event: "review-round",
    repo: "demo",
    ref: "PR-3",
    run_id: "rm1",
    role: "reviewer",
    result: "clean",
    scope: "merge-resolution",
    old_base: repo.base,
    old_head: repo.head,
    base: repo.head,
    head: repo.head2,
    dirty: false,
    ts: "2026-12-25T09:00:00+00:00",
    ref_identity: refIdentity("demo", "PR-3"),
  })}\n`;
  writeFileSync(mergeSb.ledger, mergeSeed);
  const rbOut: string[] = [];
  const rbNs = parseNs(
    `--ref PR-3 --run-id r2 --result clean --base ${repo.base} --head ${repo.head2} --rebase-from ${repo.base}..${repo.head} --evidence ev1 --repo-dir ${repo.cwd} --ledger ${mergeSb.ledger}`.split(
      " ",
    ),
    repo.cwd,
    mergeSb.home,
  );
  assert.throws(
    () =>
      runReviewRound(
        rbNs,
        p5.nodeRoundCapPorts(rbNs, {
          env: mergeSb.env,
          cwd: repo.cwd,
          print: (l) => rbOut.push(l),
        }),
      ),
    Defer,
    "rebase-from over merge-resolution history defers silently",
  );
  assert.deepEqual(
    [
      rbOut.length,
      readFileSync(mergeSb.ledger, "utf8") === mergeSeed,
      existsSync(`${mergeSb.ledger}.reviews.lock.sqlite`),
    ],
    [0, true, false],
  );

  const patchSb = makeSandbox("f3-patch");
  const prior = `${JSON.stringify({
    event: "review-round",
    repo: "demo",
    ref: "PR-3",
    run_id: "r1",
    role: "reviewer",
    result: "findings",
    finding_classes: { security: 1 },
    base: repo.base,
    head: repo.head,
    dirty: false,
    patch_id: "0123456789abcdef0123456789abcdef01234567:abcdef",
    charge_v1: 1,
    ts: "2026-12-25T09:00:00+00:00",
    ref_identity: refIdentity("demo", "PR-3"),
  })}\n`;
  writeFileSync(patchSb.ledger, prior);
  const out: string[] = [];
  const pArgs =
    `--ref PR-3 --run-id r2 --result clean --base ${repo.base} --head ${repo.head2} --evidence ev2 --now 2026-12-25T10:00:00Z`.split(
      " ",
    );
  const ns = parseNs(
    [...pArgs, "--repo-dir", repo.cwd, "--ledger", patchSb.ledger],
    repo.cwd,
    patchSb.home,
  );
  const rc = runReviewRound(
    ns,
    p5.nodeRoundCapPorts(ns, { env: patchSb.env, cwd: repo.cwd, print: (l) => out.push(l) }),
  );
  assert.equal(rc, 0, out.join("\n"));
  const written = readFileSync(patchSb.ledger, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Row)
    .find((row) => row.run_id === "r2");
  assert.ok(written !== undefined);
  assert.equal(written.charge_v1, 1);
  assert.equal(written.preserved_from, undefined);
});

void test("F4: patchHold changed-base conflict (a.ts + b.ts) and non-ASCII filename defer cleanly before lock matching Python", () => {
  const repo = makeRepo("f4");
  repo.git("checkout", "-b", "moved-base", repo.base);
  writeFileSync(join(repo.cwd, "a.ts"), "main-a\nline2\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "main-conflict");
  const newBase = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.cwd, "a.ts"), "resolved-a\nline2\n");
  writeFileSync(join(repo.cwd, "b.ts"), "outside-b\n");
  writeFileSync(join(repo.cwd, "ñandú.ts"), "n2\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "rebased-conflict-outside-nonascii");
  const movedHead = repo.git("rev-parse", "HEAD");

  repo.git("checkout", "-b", "same-base-nonascii", repo.head);
  writeFileSync(join(repo.cwd, "ñandú.ts"), "n-same-base\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "same-base-nonascii");
  const nonAsciiHead = repo.git("rev-parse", "HEAD");

  const [sbTs, sbPy] = [
    makeSandbox("f4-ts", "preferences:\n  review:\n    max_rounds: 1\n"),
    makeSandbox("f4-py", "preferences:\n  review:\n    max_rounds: 1\n"),
  ];
  const id = refIdentity("demo", "PR-4");
  const seed = `${[
    {
      event: "review-round",
      repo: "demo",
      ref: "PR-4",
      run_id: "r1",
      role: "reviewer",
      result: "findings",
      finding_classes: { security: 1 },
      base: repo.base,
      head: repo.head,
      dirty: false,
      charge_v1: 1,
      ts: "2026-12-25T09:00:00+00:00",
      ref_identity: id,
    },
    {
      event: "review-cap",
      repo: "demo",
      ref: "PR-4",
      decision: "final-review",
      base: repo.base,
      head: repo.head,
      cycle: "cy4",
      worker_run: "final-1",
      ts: "2026-12-25T09:05:00+00:00",
      ref_identity: id,
    },
    {
      event: "review-round",
      repo: "demo",
      ref: "PR-4",
      run_id: "final-1",
      role: "reviewer",
      result: "clean",
      implementer: "gemini-4-neon",
      base: repo.base,
      head: repo.head,
      dirty: false,
      cap_decision: "land",
      exact_run: true,
      ts: "2026-12-25T09:10:00+00:00",
      ref_identity: id,
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n")}\n`;
  writeFileSync(sbTs.ledger, seed);
  writeFileSync(sbPy.ledger, seed);

  const movedArgs = `--ref PR-4 --cap --base ${newBase} --head ${movedHead}`.split(" ");
  const pyMoved = runPy(movedArgs, repo.cwd, sbPy);
  assert.equal(pyMoved.rc, 3, pyMoved.stdout);
  assert.ok(
    pyMoved.stdout.includes(
      '("a/\\303\\261and\\303\\272.ts" "b/\\303\\261and\\303\\272.ts", a.ts, b.ts)',
    ),
    pyMoved.stdout,
  );
  assert.throws(() => runTs(movedArgs, repo.cwd, sbTs), Defer);
  assert.deepEqual(
    [readFileSync(sbTs.ledger, "utf8") === seed, existsSync(`${sbTs.ledger}.reviews.lock.sqlite`)],
    [true, false],
  );

  const sameArgs = `--ref PR-4 --cap --base ${repo.base} --head ${nonAsciiHead}`.split(" ");
  const pySame = runPy(sameArgs, repo.cwd, sbPy);
  assert.equal(pySame.rc, 3, pySame.stdout);
  assert.ok(
    pySame.stdout.includes('("a/\\303\\261and\\303\\272.ts" "b/\\303\\261and\\303\\272.ts")'),
    pySame.stdout,
  );
  assert.throws(() => runTs(sameArgs, repo.cwd, sbTs), Defer);
  assert.deepEqual(
    [readFileSync(sbTs.ledger, "utf8") === seed, existsSync(`${sbTs.ledger}.reviews.lock.sqlite`)],
    [true, false],
  );
});
