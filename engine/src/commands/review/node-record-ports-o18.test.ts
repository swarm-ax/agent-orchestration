// O18-1: autonomous unit & git-integration tests for wired record & patch-compare primitives
// (ci, fullCoverage, bindCandidate, sameTarget, redesignRounds, capHistory, patch.compare).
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { refIdentity } from "../ledger/attempt.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import {
  nodeRecordPorts,
  nodeRoundCapPorts,
  nodeRoundPorts,
  nodeTarget,
  runNodeRecord,
  runReviewRound,
  type RecordInput,
  type Row,
} from "./entry.ts";

const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-o18-1-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
  AO_ALLOW_PYTHON: "0",
  AO_HOST_ID: "host-o18-1",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const OPTS: Row = {
  max_rounds: 3,
  max_self_passes: 2,
  on_cap: "final-review",
  post_cap_fix_review: "never",
  round_counting: "patch",
  stop_on_regression: true,
  after_cap_blocking: ["security"],
  after_cap_nonblocking: ["follow-up", "accepted-risk"],
  block_followups_before_cap: false,
};

const readRows = (path: string): Row[] =>
  !existsSync(path)
    ? []
    : readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Row);

function makeRepo(name: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(cwd, "other.ts"), "export const o = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-m", "c1");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 3;\n");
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
  };
  return { home, assets, ledger, env };
}

const parsedNs = (argv: readonly string[], cwd: string, home: string): Row => {
  const res = parseReviewRound(["review-round", ...argv], { cwd, home });
  assert.equal(res.status, "ok", JSON.stringify(res));
  return res.namespace;
};

const recInput = (ledger: string, record: Row, extra: Partial<RecordInput> = {}): RecordInput => ({
  path: ledger,
  record: { event: "review-round", role: "reviewer", repo: "demo", ref: "PR-1", ...record },
  now: "2026-12-25T10:00:00+00:00",
  selfLimit: 2,
  aliases: new Map(),
  options: OPTS,
  adjudicate: false,
  coordinates: { base: record.base ?? null, head: record.head ?? null },
  ...extra,
});

const recPorts = (
  inp: RecordInput,
  a: Row,
  cwd: string,
  env: Record<string, string>,
  assets = { map: new Map(), text: "" },
) =>
  nodeRecordPorts(inp, {
    a,
    repoDir: cwd,
    repo: "demo",
    assets,
    env,
    cwd,
    print: () => undefined,
    retry: () => "retry",
  });

void test("O18-1 fullCoverage: uncovered --delta-from returns canonical refusal; covered delta succeeds", () => {
  const [repo, sb] = [makeRepo("delta-cov"), makeSandbox("delta-cov")];
  const argv =
    `--ref PR-10 --run-id r1 --result clean --base ${repo.base} --head ${repo.head2} --delta-from ${repo.head} --evidence ev1 --repo-dir ${repo.cwd} --ledger ${sb.ledger} --now 2026-12-25T10:00:00Z`.split(
      " ",
    );
  const ns = parsedNs(argv, repo.cwd, sb.home);
  const out: string[] = [];
  const rc = runReviewRound(
    ns,
    nodeRoundPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => out.push(l) }),
  );
  assert.equal(rc, 1, out.join("\n"));
  assert.ok(out.some((l) => l.includes(`record the review of ${repo.head} first`)));

  const seed: Row = {
    event: "review-round",
    repo: "demo",
    ref: "PR-10",
    run_id: "r0",
    role: "reviewer",
    result: "findings",
    finding_classes: { security: 1 },
    base: repo.base,
    head: repo.head,
    dirty: false,
    evidence: ["ev0"],
    ts: "2026-12-25T09:00:00+00:00",
    ref_identity: refIdentity("demo", "PR-10"),
  };
  writeFileSync(sb.ledger, `${JSON.stringify(seed)}\n`);
  const okOut: string[] = [];
  assert.equal(
    runReviewRound(
      ns,
      nodeRoundPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => okOut.push(l) }),
    ),
    0,
    okOut.join("\n"),
  );
  assert.equal(
    readRows(sb.ledger)
      .filter((r) => r.event === "review-round")
      .at(-1)?.delta_from,
    repo.head,
  );
});

void test("O18-1 bindCandidate: matching git write-tree binds candidate_sha256; mismatch returns stage error", () => {
  const [repo, sb] = [makeRepo("cand-bind"), makeSandbox("cand-bind")];
  writeFileSync(join(repo.cwd, "app.ts"), "export const v = 42;\n");
  repo.git("add", "app.ts");
  const treeSha = repo.git("write-tree");
  const headCommit = repo.git("rev-parse", "HEAD");
  const otherTree = repo.git("rev-parse", `${repo.base}^{tree}`);

  const inp = recInput(sb.ledger, {
    ref: "PR-11",
    run_id: "c1",
    result: "clean",
    base: repo.base,
    head: treeSha,
    dirty: true,
    evidence: ["ev-cand"],
    _candidate: true,
  });
  const bound = runNodeRecord(
    inp,
    recPorts(inp, { ref: "PR-11", base: repo.base, head: treeSha }, repo.cwd, sb.env),
  );
  assert.equal(bound.kind, "recorded");
  assert.deepEqual(
    [bound.written, bound.row.head, bound.row.candidate_parent, "_candidate" in bound.row],
    [true, treeSha, headCommit, false],
  );
  assert.equal((bound.row.candidate_sha256 as string).length, 64);

  const badInp = recInput(sb.ledger, {
    ref: "PR-11",
    run_id: "c2",
    result: "clean",
    base: repo.base,
    head: otherTree,
    dirty: true,
    evidence: ["ev-cand"],
    _candidate: true,
  });
  const bad = runNodeRecord(
    badInp,
    recPorts(badInp, { ref: "PR-11", base: repo.base, head: otherTree }, repo.cwd, sb.env),
  );
  assert.deepEqual(bad, {
    kind: "invalid",
    message: "stage the reviewed tree and rerun review-round with its git write-tree SHA",
  });
});

void test("O18-1 ci: --forge-state failing check sets red_ci and CI summary; candidate emits verify advisory", () => {
  const [repo, sb] = [makeRepo("forge-ci"), makeSandbox("forge-ci")];
  const failState = join(TEMP, "forge-fail.json");
  const passState = join(TEMP, "forge-pass.json");
  writeFileSync(
    failState,
    JSON.stringify({
      target: "PR-12",
      head: repo.head,
      checks: [
        { name: "lint", status: "passed", required: true },
        { name: "unit", status: "failed", required: true },
      ],
    }),
  );
  writeFileSync(
    passState,
    JSON.stringify({
      target: "PR-12",
      head: repo.head,
      checks: [{ name: "unit", status: "passed", required: true }],
    }),
  );

  const inp = recInput(sb.ledger, {
    ref: "PR-12",
    run_id: "ci-1",
    result: "clean",
    base: repo.base,
    head: repo.head,
    dirty: false,
    evidence: ["ev1"],
  });
  const aFail = { ref: "PR-12", base: repo.base, head: repo.head, forge_state: failState };
  const recorded = runNodeRecord(inp, recPorts(inp, aFail, repo.cwd, sb.env));
  assert.equal(recorded.kind, "recorded");
  assert.equal(recorded.row.red_ci, true);
  assert.deepEqual(recorded.ci.failed, ["unit"]);
  assert.ok(
    recorded.ci.lines.some((l) => l.includes(`CI at ${repo.head}: passed: lint; failed: unit`)),
  );

  const conflict = runNodeRecord(
    inp,
    recPorts(inp, { ...aFail, forge_state: passState }, repo.cwd, sb.env),
  );
  assert.deepEqual(conflict, {
    kind: "invalid",
    message: "use the original CI result for review ci-1 or pass a new reviewer turn ID",
  });

  writeFileSync(join(repo.cwd, "app.ts"), "export const v = 99;\n");
  repo.git("add", "app.ts");
  const treeSha = repo.git("write-tree");
  const candInp = recInput(sb.ledger, {
    ref: "PR-12",
    run_id: "ci-cand",
    result: "clean",
    base: repo.base,
    head: treeSha,
    dirty: true,
    evidence: ["ev-cand"],
    _candidate: true,
  });
  const candRec = runNodeRecord(
    candInp,
    recPorts(
      candInp,
      { ref: "PR-12", base: repo.base, head: treeSha, forge_state: failState },
      repo.cwd,
      sb.env,
    ),
  );
  assert.equal(candRec.kind, "recorded");
  assert.equal(candRec.row.red_ci, undefined);
  assert.deepEqual(candRec.ci.failed, []);
  assert.deepEqual(candRec.ci.lines, ["advisory: verify forge CI on the resulting commit"]);
});

void test("O18-1 patch.compare: re-recording on identical or rebased same patch runs VersionObservation natively", () => {
  const [repo, sb] = [makeRepo("patch-cmp"), makeSandbox("patch-cmp")];
  repo.git("checkout", "-b", "base-move", repo.base);
  writeFileSync(join(repo.cwd, "other.ts"), "export const o = 2;\n");
  repo.git("add", "other.ts");
  repo.git("commit", "-m", "main-advance");
  const newBase = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.cwd, "app.ts"), "export const v = 2;\n");
  repo.git("add", "app.ts");
  repo.git("commit", "-m", "c1-rebased");
  const rebasedHead = repo.git("rev-parse", "HEAD");

  const runCap = (argv: readonly string[]) => {
    const out: string[] = [];
    const ns = parsedNs(
      [...argv, "--repo-dir", repo.cwd, "--ledger", sb.ledger],
      repo.cwd,
      sb.home,
    );
    const rc = runReviewRound(
      ns,
      nodeRoundCapPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => out.push(l) }),
    );
    return { rc, out };
  };
  const r1 = runCap(
    `--ref feat-x --run-id r1 --result findings --finding-class security=1 --base ${repo.base} --head ${repo.head} --evidence ev1 --now 2026-12-25T10:00:00Z`.split(
      " ",
    ),
  );
  assert.equal(r1.rc, 0, r1.out.join("\n"));
  const row1 = readRows(sb.ledger).find((r) => r.run_id === "r1");
  assert.ok(row1 !== undefined && typeof row1.patch_id === "string");
  assert.equal(row1.charge_v1, 1);

  const r2 = runCap(
    `--ref feat-x --run-id r2 --result findings --finding-class security=1 --base ${newBase} --head ${rebasedHead} --evidence ev2 --now 2026-12-25T10:01:00Z`.split(
      " ",
    ),
  );
  assert.equal(r2.rc, 0, r2.out.join("\n"));
  const row2 = readRows(sb.ledger).find((r) => r.run_id === "r2");
  assert.deepEqual([row2?.charge_v1, row2?.preserved_from], [0, row1.patch_id]);

  const r3 = runCap(
    `--ref feat-x --run-id r3 --result clean --base ${repo.base} --head ${repo.head2} --evidence ev3 --now 2026-12-25T10:02:00Z`.split(
      " ",
    ),
  );
  assert.equal(r3.rc, 0, r3.out.join("\n"));
  const row3 = readRows(sb.ledger).find((r) => r.run_id === "r3");
  assert.deepEqual([row3?.charge_v1, row3?.preserved_from], [1, undefined]);
});

void test("O18-1 sameTarget: detects moved target tip under lock and returns canonical error", () => {
  const [repo, sb] = [makeRepo("same-target"), makeSandbox("same-target")];
  const remoteDir = join(TEMP, "same-target-remote.git");
  assert.equal(spawnSync("git", ["init", "--bare", remoteDir], { env: COMMIT_ENV }).status, 0);
  repo.git("remote", "add", "origin", remoteDir);
  repo.git("update-ref", "refs/remotes/origin/main", repo.base);
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  const a: Row = { ref: "PR-14", base: repo.base, head: repo.head };
  const assets = { map: new Map(), text: "" };
  const initialTarget = nodeTarget(a, repo.cwd, assets, sb.env, () => undefined);
  assert.deepEqual([initialTarget.tip, initialTarget.reviewable], [repo.base, true]);

  const priorRow: Row = {
    event: "review-round",
    repo: "demo",
    ref: "PR-14",
    run_id: "r1",
    role: "reviewer",
    result: "clean",
    base: repo.base,
    head: repo.head,
    dirty: false,
    evidence: ["ev1"],
    cap_cycle: "cy-1",
    ts: "2026-12-25T09:00:00+00:00",
    ref_identity: refIdentity("demo", "PR-14"),
  };
  writeFileSync(sb.ledger, `${JSON.stringify(priorRow)}\n`);

  const inp = recInput(
    sb.ledger,
    {
      ref: "PR-14",
      run_id: "r1",
      result: "clean",
      base: repo.base,
      head: repo.head,
      dirty: false,
      evidence: ["ev1"],
    },
    { target: initialTarget },
  );
  const ports = recPorts(inp, a, repo.cwd, sb.env, assets);
  assert.equal(ports.turn.sameTarget(), true);

  repo.git("checkout", "-b", "origin-advance", repo.base);
  writeFileSync(join(repo.cwd, "other.ts"), "export const o = 99;\n");
  repo.git("add", "other.ts");
  repo.git("commit", "-m", "origin-move");
  repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD"));

  assert.equal(ports.turn.sameTarget(), false);
  assert.deepEqual(runNodeRecord(inp, ports), {
    kind: "invalid",
    message: "target changed; fetch the current target and rerun review-round",
  });
  const noTarget = recPorts(
    recInput(sb.ledger, { ref: "PR-14", run_id: "r2", result: "clean" }),
    a,
    repo.cwd,
    sb.env,
    assets,
  );
  assert.equal(noTarget.turn.sameTarget(), false);
});

void test("O18-1 redesignRounds and capHistory resolve natively over review-cap and cap_decision rows", () => {
  const [repo, sb] = [makeRepo("cap-hist"), makeSandbox("cap-hist")];
  const id = refIdentity("demo", "PR-15");
  const rows: Row[] = [
    {
      event: "review-round",
      repo: "demo",
      ref: "PR-15",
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
      ref: "PR-15",
      decision: "final-review",
      base: repo.base,
      head: repo.head,
      worker_run: "final-1",
      ts: "2026-12-25T09:05:00+00:00",
      ref_identity: id,
    },
    {
      event: "review-round",
      repo: "demo",
      ref: "PR-15",
      run_id: "final-1",
      role: "reviewer",
      result: "regression",
      base: repo.base,
      head: repo.head,
      dirty: false,
      cap_decision: "close-and-redesign",
      ts: "2026-12-25T09:10:00+00:00",
      ref_identity: id,
    },
  ];
  writeFileSync(sb.ledger, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);

  const inp = recInput(sb.ledger, {
    ref: "PR-15",
    run_id: "r2",
    result: "clean",
    base: repo.base,
    head: repo.head,
    dirty: false,
  });
  const ports = recPorts(inp, { ref: "PR-15", base: repo.base, head: repo.head }, repo.cwd, sb.env);
  const history = ports.cap.history();
  assert.deepEqual(
    [
      history.rounds.length,
      history.decision.decision,
      history.final.run_id,
      history.snapshots.length,
    ],
    [2, "final-review", "final-1", 1],
  );
  assert.deepEqual(
    ports.redesignRounds().map((r) => r.run_id),
    ["r1", "final-1"],
  );
});
