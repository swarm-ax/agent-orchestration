// Red->green tests for PR #3777 R1 (per-pass declaredNames memoization + fresh recheck)
// and R2 (canonical stored endpoint requirement matching Python's _repository(repo) == repo).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { COMMIT_ENV, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { Changed } from "./node-round-helpers.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { LockMeter } from "./reviews-lock.ts";
import { admitRound } from "./round-admission.ts";

type Row = Record<string, unknown>;
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-xproj-guards-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_PATH = process.env.PATH ?? "/usr/bin:/bin";
const BASE_ENV: Record<string, string> = {
  PATH: BASE_PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const REAL_GIT = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
const TS = "2026-12-25T09:00:00+00:00";

let seq = 0;
function makeCheckout(name: string, remote: string) {
  const cwd = join(TEMP, `repo-${seq++}`);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", remote);
  writeFileSync(join(cwd, "AGENTS.md"), `## Orchestration\n- Repo-name: ${name}\n`);
  writeFileSync(join(cwd, "file.txt"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "file.txt"), "head\n");
  git("add", ".");
  git("commit", "-m", "head");
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { cwd, base, head, git };
}

function makeSpiedSandbox(rows: readonly Row[]) {
  const dir = join(TEMP, `sb-${seq++}`);
  const home = join(dir, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const [codexHome, claudeDir, binDir] = [
    join(home, ".codex"),
    join(home, ".claude"),
    join(dir, "spy-bin"),
  ];
  for (const p of [cfg, codexHome, claudeDir, binDir]) mkdirSync(p, { recursive: true });
  const logFile = join(dir, "git.log");
  writeFileSync(logFile, "");
  const wrapper = join(binDir, "git");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(logFile)}\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const [assets, pyLedger, tsLedger] = ["assets.yaml", "py.jsonl", "ts.jsonl"].map((f) =>
    join(cfg, f),
  ) as [string, string, string];
  const content = rows.map((r) => JSON.stringify(r) + "\n").join("");
  writeFileSync(assets, "");
  writeFileSync(pyLedger, content);
  writeFileSync(tsLedger, content);
  const env: Record<string, string> = {
    ...BASE_ENV,
    PATH: `${binDir}:${BASE_PATH}`,
    HOME: home,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-xproj-guards",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const gitCalls = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter((l) => l !== "");
  return { home, assets, pyLedger, tsLedger, content, env, gitCalls };
}

const sha = (n: number, salt: string) => (salt + n.toString(16).padStart(39, "0")).slice(0, 40);

function foreignPrRows(count: number, item = "1403"): Row[] {
  const out: Row[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      event: "review-round",
      repo: "app-two",
      ref: `#${item}`,
      ref_identity: {
        version: 1,
        kind: "pr",
        authority: "github.com",
        repo_path: "org-b/app-two",
        item_id: item,
        proof: { fetch: "github.com/org-b/app-two" },
      },
      run_id: `rev-${i}`,
      role: "reviewer",
      result: "clean",
      base: sha(i * 2 + 1, "a"),
      head: sha(i * 2 + 2, "b"),
      ts: TS,
    });
  }
  return out;
}

const appOne = makeCheckout("app-one", "https://github.com/org-a/app-one.git");

void test("R1: git log and total git calls stay constant as foreign PR rows scale 1 -> 10 -> 30", (t) => {
  pinUuid(t);
  const counts: Record<number, { total: number; logs: number }> = {};
  for (const n of [1, 10, 30] as const) {
    const sb = makeSpiedSandbox(foreignPrRows(n));
    const argv = (ledger: string) => [
      "--ref",
      "github.com/org-a/app-one#1403",
      "--self",
      "--run-id",
      "s1",
      "--repo-dir",
      appOne.cwd,
      "--assets",
      sb.assets,
      "--ledger",
      ledger,
      "--now",
      NOW,
    ];
    const py = runPython(appOne.cwd, argv(sb.pyLedger), sb.env);
    assert.equal(py.rc, 0, py.stdout + py.stderr);
    const ts = runReviewRoundCommand(argv(sb.tsLedger), {
      cwd: appOne.cwd,
      home: sb.home,
      env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
    });
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, py.rc);
    assert.equal(ts.stdout, py.stdout);
    const calls = sb.gitCalls();
    const logs = calls.filter((line) => line.includes(" log ")).length;
    counts[n] = { total: calls.length, logs };
  }
  const c1 = counts[1];
  const c10 = counts[10];
  const c30 = counts[30];
  assert.ok(c1 !== undefined && c10 !== undefined && c30 !== undefined);
  assert.equal(c10.logs, c1.logs, `git log scaled 1->10: ${JSON.stringify(counts)}`);
  assert.equal(c30.logs, c1.logs, `git log scaled 1->30: ${JSON.stringify(counts)}`);
  assert.equal(c10.total, c1.total, `total git calls scaled 1->10: ${JSON.stringify(counts)}`);
  assert.equal(c30.total, c1.total, `total git calls scaled 1->30: ${JSON.stringify(counts)}`);
});

void test("R1: re-verification pass reads committed Repo-name history freshly after rename", () => {
  const repo = makeCheckout("app-one", "https://github.com/org-a/app-one.git");
  const sb = makeSpiedSandbox(foreignPrRows(3));
  const ns: Record<string, unknown> = {
    cmd: "review-round",
    ref: "github.com/org-a/app-one#1403",
    self_review: true,
    run_id: "s1",
    repo_dir: repo.cwd,
    assets: sb.assets,
    ledger: sb.tsLedger,
    now: NOW,
  };
  const adm = admitRound(ns, repo.cwd, sb.env);
  assert.equal(adm.admissionHold("app-one"), undefined);
  // verify() must issue a fresh declaredNames() git log read instead of reusing the pass cache.
  const logsBeforeVerify = sb.gitCalls().filter((line) => line.includes(" log ")).length;
  adm.verify();
  const logsAfterVerify = sb.gitCalls().filter((line) => line.includes(" log ")).length;
  assert.ok(
    logsAfterVerify > logsBeforeVerify,
    `expected fresh git log on verify(): before=${logsBeforeVerify} after=${logsAfterVerify}`,
  );
  // Mutate committed Repo-name history between initial admission and verify()/prepare() rechecks.
  writeFileSync(join(repo.cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: app-two\n");
  repo.git("add", "AGENTS.md");
  repo.git("commit", "-m", "rename to app-two");
  writeFileSync(join(repo.cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: app-one\n");
  repo.git("add", "AGENTS.md");
  repo.git("commit", "-m", "restore app-one");
  assert.throws(() => adm.verify(), Changed);
  const lines = readFileSync(sb.tsLedger, "utf8")
    .split("\n")
    .filter((text) => text !== "")
    .map((text, index) => ({ pos: index, segment: sb.tsLedger, number: index + 1, text }));
  assert.throws(() => adm.prepare("app-one", lines, () => true), Changed);
});

const nonCanonicalCases: readonly [string, Row][] = [
  [
    "uppercase authority GITHUB.COM",
    {
      version: 1,
      kind: "pr",
      authority: "GITHUB.COM",
      repo_path: "org-b/app-two",
      item_id: "1403",
      proof: { fetch: "GITHUB.COM/org-b/app-two" },
    },
  ],
  [
    "mixed-case GitHub repo_path Org-B/App-Two (fetch)",
    {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "Org-B/App-Two",
      item_id: "1403",
      proof: { fetch: "github.com/Org-B/App-Two" },
    },
  ],
  [
    "mixed-case GitHub repo_path Org-B/App-Two (fetch+route)",
    {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "Org-B/App-Two",
      item_id: "1403",
      proof: { fetch: "github.com/Org-B/App-Two", route: "pull" },
    },
  ],
  [
    "mixed-case GitHub repo_path Org-B/App-Two (adapter)",
    {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "Org-B/App-Two",
      item_id: "1403",
      proof: { adapter: "github", target: "github.com/Org-B/App-Two#1403" },
    },
  ],
  [
    "trailing .git suffix on repo_path",
    {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "org-b/app-two.git",
      item_id: "1403",
      proof: { fetch: "github.com/org-b/app-two.git" },
    },
  ],
];

for (const [label, identity] of nonCanonicalCases) {
  void test(`R2 negative: non-canonical stored PR identity (${label}) defers pre-lock`, () => {
    const row: Row = {
      event: "review-round",
      repo: "app-two",
      ref: "#1403",
      ref_identity: identity,
      run_id: "rev-nc",
      role: "reviewer",
      result: "clean",
      base: sha(1, "c"),
      head: sha(2, "d"),
      ts: TS,
    };
    const sb = makeSpiedSandbox([row]);
    const beforeFiles = readdirSync(dirname(sb.tsLedger));
    const lockMeter = new LockMeter();
    const res = runReviewRoundCommand(
      [
        "--ref",
        "github.com/org-a/app-one#1403",
        "--self",
        "--run-id",
        "s1",
        "--repo-dir",
        appOne.cwd,
        "--assets",
        sb.assets,
        "--ledger",
        sb.tsLedger,
        "--now",
        NOW,
      ],
      { cwd: appOne.cwd, home: sb.home, env: { ...sb.env, AO_ALLOW_PYTHON: "0" }, lockMeter },
    );
    assert.deepEqual(res, {
      status: "defer",
      reason: "cross-project ref requires Python admission",
    });
    assert.equal(readFileSync(sb.tsLedger, "utf8"), sb.content);
    assert.deepEqual(readdirSync(dirname(sb.tsLedger)), beforeFiles);
    assert.equal(lockMeter.attempts, 0);
  });
}

void test("R2 positive: canonical stored github.com/org-b/app-two continues to be admitted", (t) => {
  pinUuid(t);
  const sb = makeSpiedSandbox(foreignPrRows(1));
  const argv = (ledger: string) => [
    "--ref",
    "github.com/org-a/app-one#1403",
    "--self",
    "--run-id",
    "s1",
    "--repo-dir",
    appOne.cwd,
    "--assets",
    sb.assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
  ];
  const py = runPython(appOne.cwd, argv(sb.pyLedger), sb.env);
  assert.equal(py.rc, 0, py.stdout);
  const ts = runReviewRoundCommand(argv(sb.tsLedger), {
    cwd: appOne.cwd,
    home: sb.home,
    env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
  });
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.equal(ts.exitCode, py.rc);
  assert.equal(ts.stdout, py.stdout);
});
