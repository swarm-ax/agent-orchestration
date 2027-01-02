// Real-Python differential tests for B7a P9b1 node-facts and node-reviews adapters (#617).
// Compares nodePreflightFacts, nodePolicyFacts, nodeReviewEvidence, nodeReviewApproval,
// and nodeApprovedLanding directly against skills/agent-orchestration/scripts/orch.py land-check
// on real git repositories (missing-review hold, findings hold, clean pass, and P8b F1/F2).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { parseAssets } from "../../core/entry.ts";
import { Defer } from "../review/report-text.ts";
import {
  nodeApprovedLanding,
  nodeCheckoutGit,
  nodePolicyFacts,
  nodePreflightFacts,
  nodeReadJson,
  nodeReviewApproval,
  nodeReviewEvidence,
  precheckEntries,
  stopHold,
  type GateLike,
  type PreSlice,
  type RC,
} from "./entry-p9b1.ts";
import * as ld from "./entry.ts";

type NodeLandingEnv = RC["o"];

const ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

interface RepoFixture {
  readonly dir: string;
  readonly repo: string;
  readonly assets: string;
  readonly base: string;
  readonly head: string;
  readonly env: Readonly<Record<string, string>>;
}

function makeRepoFixture(policyMd: string): RepoFixture {
  const dir = mkdtempSync(join(tmpdir(), "p9b1-proc-"));
  const home = join(dir, "home");
  const repo = join(dir, "demo");
  const bare = join(dir, "origin.git");
  const state = join(dir, "state");
  for (const d of [home, repo, bare, state]) mkdirSync(d, { recursive: true });
  git(bare, ["init", "--bare", "-b", "main"]);
  git(repo, ["init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  writeFileSync(join(repo, "AGENTS.md"), policyMd);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["remote", "add", "origin", "https://github.com/org/demo.git"]);
  git(repo, ["push", bare, "HEAD:refs/heads/main"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", base]);
  git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  git(repo, ["checkout", "-b", "feat"]);
  writeFileSync(join(repo, "feat.txt"), "feature change\n");
  git(repo, ["add", "feat.txt"]);
  git(repo, ["commit", "-m", "feat"]);
  const head = git(repo, ["rev-parse", "HEAD"]);
  const assets = join(state, "assets.yaml");
  writeFileSync(assets, "preferences:\n  review:\n    cross_family_high_risk: false\n");
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AO_HOST_ID: "host-p9b1-diff",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  return { dir, repo, assets, base, head, env };
}

function runPy(args: readonly string[], cwd: string, env: Readonly<Record<string, string>>) {
  const res = spawnSync("python3", [ORCH, "land-check", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
  });
  return { exitCode: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function runP9b1Local(
  fx: RepoFixture,
  ledger: string,
  extra: Record<string, unknown> = {},
): { exitCode: number; stdout: string } {
  const lines: string[] = [];
  const emit = (l: string) => void lines.push(l);
  const envO: NodeLandingEnv = { cwd: fx.repo, env: fx.env, out: emit };
  const parsed = parseAssets(
    "preferences:\n  review:\n    cross_family_high_risk: false\n",
    fx.assets,
  );
  assert.equal(parsed.ok, true);
  const assets = parsed.assets;
  const a: ld.LandArgs = {
    ref: "item-1",
    risk: "low",
    repo: fx.repo,
    base: fx.base,
    head: fx.head,
    assets: fx.assets,
    ledger,
    ...extra,
  };
  const readJson = nodeReadJson(fx.env, fx.repo);
  const reminders: Array<{ fn: () => string | readonly string[] | null; prefix: string }> = [];
  const flushReminders = () => {
    for (const r of reminders.splice(0)) {
      const msg = r.fn();
      const items = msg === null ? [] : Array.isArray(msg) ? msg : [msg];
      for (const line of items) emit(`${r.prefix}${line}`);
    }
  };
  const gate: GateLike = {
    landingDecision: null,
    deferReminder: (fn, prefix = "advisory") => void reminders.push({ fn, prefix }),
    hold: (_r, act, _rec, em = emit) => {
      flushReminders();
      if (act !== undefined && act !== null && act !== "") em(`action: ${act}`);
      return 3;
    },
    recordPassed: () => flushReminders(),
  };
  const preFacts = nodePreflightFacts(envO, { repoDir: fx.repo, assets, emit, ledgerPath: ledger });
  const li = ld.landingInputs({
    a,
    repoDir: fx.repo,
    ledgerRealpath: preFacts.realpath(ledger),
    assets,
    readJson,
    emit,
    facts: preFacts,
  });
  if ("rc" in li) {
    const exitCode = stopHold(a, gate, li, "preflight", emit);
    return { exitCode, stdout: lines.map((l) => `${l}\n`).join("") };
  }
  Object.assign(a, li.a);
  const polFacts = nodePolicyFacts(envO, {
    a,
    replay: li.replay,
    repoDir: fx.repo,
    assets,
    rawAssets: assets,
    targetPolicy: li.loaded.parsed,
    ledgerPath: ledger,
  });
  const lp = ld.landingPolicy({
    a,
    replay: li.replay,
    assets,
    rawAssets: assets,
    policy: li.loaded.parsed,
    prepared: null,
    adapter: null,
    readJson,
    emit,
    receiptMode: li.receiptMode,
    localTip: li.localTip,
    loaded: li.loaded,
    facts: polFacts,
  });
  if ("rc" in lp) {
    const exitCode = stopHold(a, gate, lp, "policy", emit);
    return { exitCode, stdout: lines.map((l) => `${l}\n`).join("") };
  }
  const ckGit = nodeCheckoutGit(envO, fx.repo);
  precheckEntries(ledger, a, lp, ckGit);
  const pre: PreSlice = {
    repoDir: fx.repo,
    assetsPath: fx.assets,
    catalogPath: "",
    ledgerPath: ledger,
    gate,
    replay: li.replay,
    clearing: false,
    li,
    prepared: null,
    landingPreflight: null,
    decidedAssets: { decided: "", read: () => "" },
    assets,
    grants: new Map(),
    gateInputs: {},
  };
  const rc: RC = {
    o: envO,
    a,
    pre,
    pol: { ledgerPath: ledger, lp, parsed: li.loaded.parsed },
    git: nodeCheckoutGit(envO, fx.repo),
    exec: (req) => {
      const r = spawnSync(req.file, [...req.args], { cwd: req.cwd, env: req.env });
      return {
        kind: "exit",
        status: r.status ?? 1,
        stdout: Buffer.from(r.stdout),
        stderr: Buffer.from(r.stderr),
      };
    },
    recheck: { lock: (_d, w) => w(), revision: () => null, refreshLocked: () => undefined },
    appendMC: () => undefined,
  };
  const ev = nodeReviewEvidence(rc, null, emit);
  if (typeof ev === "number") return { exitCode: ev, stdout: lines.map((l) => `${l}\n`).join("") };
  const app = nodeReviewApproval(rc, ev, null, emit);
  if (typeof app === "number")
    return { exitCode: app, stdout: lines.map((l) => `${l}\n`).join("") };
  const exitCode = nodeApprovedLanding(rc, ev, app, [null, null], emit);
  return { exitCode, stdout: lines.map((l) => `${l}\n`).join("") };
}

void test("differential: P9b1 facts + review stages match orch.py on missing review, findings hold, and clean pass", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    const baseArgs = [
      "--ref",
      "item-1",
      "--risk",
      "low",
      "--repo-dir",
      fx.repo,
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--assets",
      fx.assets,
    ];
    const norm = (s: string) => s.replaceAll("ts-", "X-").replaceAll("py-", "X-");

    // 1. Missing review -> advice hold
    const [pyM, tsM] = [join(fx.dir, "state/py-m.jsonl"), join(fx.dir, "state/ts-m.jsonl")];
    const pyHold = runPy([...baseArgs, "--ledger", pyM], fx.repo, fx.env);
    const tsHold = runP9b1Local(fx, tsM);
    assert.equal(tsHold.exitCode, 3);
    assert.equal(tsHold.exitCode, pyHold.exitCode);
    assert.equal(norm(tsHold.stdout), norm(pyHold.stdout));

    // 2. Open blocking findings -> findings hold with recovery command
    const [pyF, tsF] = [join(fx.dir, "state/py-f.jsonl"), join(fx.dir, "state/ts-f.jsonl")];
    const findingRow = {
      event: "review-round",
      repo: "demo",
      ref: "item-1",
      base: fx.base,
      head: fx.head,
      result: "findings",
      findings: { correctness: 1 },
      dirty: false,
      run_id: "rev-f1",
      evidence: ["diff-f1"],
      ts: "2026-12-25T10:00:00Z",
    };
    writeFileSync(pyF, JSON.stringify(findingRow) + "\n");
    writeFileSync(tsF, JSON.stringify(findingRow) + "\n");
    const pyFind = runPy([...baseArgs, "--ledger", pyF], fx.repo, fx.env);
    const tsFind = runP9b1Local(fx, tsF);
    assert.equal(tsFind.exitCode, 3);
    assert.equal(tsFind.exitCode, pyFind.exitCode);
    assert.equal(norm(tsFind.stdout), norm(pyFind.stdout));

    // 3. Clean review -> approved landing pass (exit 0)
    const [pyC, tsC] = [join(fx.dir, "state/py-c.jsonl"), join(fx.dir, "state/ts-c.jsonl")];
    const cleanRow = {
      event: "review-round",
      repo: "demo",
      ref: "item-1",
      base: fx.base,
      head: fx.head,
      result: "clean",
      dirty: false,
      run_id: "rev-c1",
      evidence: ["diff-ok"],
      ts: "2026-12-25T10:00:00Z",
    };
    writeFileSync(pyC, JSON.stringify(cleanRow) + "\n");
    writeFileSync(tsC, JSON.stringify(cleanRow) + "\n");
    const pyPass = runPy([...baseArgs, "--ledger", pyC], fx.repo, fx.env);
    const tsPass = runP9b1Local(fx, tsC);
    assert.equal(tsPass.exitCode, 0);
    assert.equal(tsPass.exitCode, pyPass.exitCode);
    assert.equal(tsPass.stdout, pyPass.stdout);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

function assertDeferVsPyHold(
  fx: RepoFixture,
  label: string,
  cliRef: string,
  finding?: { ref: string; cls: string },
): void {
  const [sDir, pyDir, tsDir] = [
    join(fx.dir, `s-${label}`),
    join(fx.dir, `py-${label}`),
    join(fx.dir, `ts-${label}`),
  ];
  for (const d of [sDir, pyDir, tsDir]) mkdirSync(d);
  let content = "";
  if (finding !== undefined) {
    const sL = join(sDir, "ledger.jsonl");
    const rr = spawnSync(
      "python3",
      [
        ORCH,
        "review-round",
        "--repo",
        "demo",
        "--repo-dir",
        fx.repo,
        "--ref",
        finding.ref,
        "--run-id",
        `rev-${label}`,
        "--base",
        fx.base,
        "--head",
        fx.head,
        "--result",
        "findings",
        "--finding-class",
        finding.cls,
        "--evidence",
        "diff-ok",
        "--assets",
        fx.assets,
        "--ledger",
        sL,
      ],
      {
        cwd: fx.repo,
        encoding: "utf8",
        env: { ...fx.env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
      },
    );
    assert.equal(rr.status, 0, `${label} review-round failed: ${rr.stdout}\n${rr.stderr}`);
    content = readFileSync(sL, "utf8");
  }
  const clean = {
    event: "review-round",
    repo: "demo",
    ref: cliRef,
    base: fx.base,
    head: fx.head,
    result: "clean",
    dirty: false,
    run_id: `ok-${label}`,
    evidence: ["diff-ok"],
    ts: "2026-12-25T10:05:00Z",
  };
  content += JSON.stringify(clean) + "\n";
  const [pyL, tsL] = [join(pyDir, "ledger.jsonl"), join(tsDir, "ledger.jsonl")];
  writeFileSync(pyL, content);
  writeFileSync(tsL, content);
  const py = runPy(
    [
      "--ref",
      cliRef,
      "--risk",
      "low",
      "--repo-dir",
      fx.repo,
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--assets",
      fx.assets,
      "--ledger",
      pyL,
    ],
    fx.repo,
    fx.env,
  );
  assert.equal(py.exitCode, 3, `${label}: Python expected rc=3, got ${py.exitCode}: ${py.stdout}`);
  assert.throws(() => runP9b1Local(fx, tsL, { ref: cliRef }), Defer, `${label}: TS must Defer`);
  assert.deepEqual(readdirSync(tsDir), ["ledger.jsonl"]);
}

void test("R3 F1 end-to-end (runP9b1Local): PR subpage findings + clean PR-7 holds in Python and Defers pre-lock in TS", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    assertDeferVsPyHold(fx, "r3-f1", "PR-7", {
      ref: "https://github.com/org/demo/pull/7/files",
      cls: "other=1",
    });
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("R3 F2 end-to-end (runP9b1Local): --ref #item-1 with clean #item-1 holds in Python and Defers pre-lock in TS", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    assertDeferVsPyHold(fx, "r3-f2", "#item-1");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("R4 F1 & F2 end-to-end (runP9b1Local): all 6 cases hold in Python and Defer pre-lock in TS", async (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const cases: Array<[string, string, string | null]> = [
    ["flat-gh-pull-7", "PR-7", "github.com/org/demo/pull/7"],
    ["flat-org-pull-7", "PR-7", "org/demo/pull/7"],
    ["pr-underscore-7", "PR-7", "PR_7"],
    ["flat-gh-pull-7-files", "PR-7", "github.com/org/demo/pull/7/files"],
    ["mixed-Pr-7-vs-7", "Pr-7", "7"],
    ["mixed-Pr-7-vs-007", "Pr-7", "007"],
    ["sentinel-item", "item", null],
  ];
  try {
    for (const [label, cliRef, rowRef] of cases) {
      await t.test(label, () => {
        assertDeferVsPyHold(
          fx,
          label,
          cliRef,
          rowRef === null ? undefined : { ref: rowRef, cls: "follow-up=1" },
        );
      });
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("R5 F1-F3 end-to-end (runP9b1Local): pull/issues non-digit refs, PR--7, and 64-char ref hold in Python and Defer pre-lock in TS", async (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const cases: Array<[string, string, string | null]> = [
    ["r5-f1-pull-word", "fix-pull-latency", null],
    ["r5-f2-issues-item", "item-1", "org/demo/issues/item-1"],
    ["r5-f3-pr-double-dash", "PR-7", "PR--7"],
    ["r5-f3-len-64", "a".repeat(64), null],
  ];
  try {
    for (const [label, cliRef, rowRef] of cases) {
      await t.test(label, () => {
        assertDeferVsPyHold(
          fx,
          label,
          cliRef,
          rowRef === null ? undefined : { ref: rowRef, cls: "follow-up=1" },
        );
      });
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
