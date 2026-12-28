// R2 (G1, G2) & CRA architect audit regression tests for B7a P9b1 (#617).
// - R2 G1: open finding under alternate ref spelling (#7, 7, pr-7, URL /pull/7 vs PR-7;
//   #item-1, /x/item-1 vs item-1; non-canonical --ref "item 1") must Defer pre-lock (0 locks).
// - R2 G2: URL --ref https://github.com/org/demo/pull/7 with empty ledger must Defer pre-lock.
// - CRA audit: AO_DAEMON_STATE_STORE set without an explicit real closing hook must Defer
//   pre-lock instead of silently returning "no-state-store" / NO_CL.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { parseAssets } from "../../core/entry.ts";
import { Defer } from "../review/report-text.ts";
import {
  defaultClosing,
  nodeCheckoutGit,
  nodePolicyFacts,
  nodePreflightFacts,
  nodeReadJson,
  precheckEntries,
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

interface Fixture {
  readonly dir: string;
  readonly repo: string;
  readonly assets: string;
  readonly base: string;
  readonly head: string;
  readonly env: Readonly<Record<string, string>>;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "p9b1-r2-"));
  const [home, repo, bare, state] = [
    join(dir, "home"),
    join(dir, "demo"),
    join(dir, "origin.git"),
    join(dir, "state"),
  ];
  for (const d of [home, repo, bare, state]) mkdirSync(d, { recursive: true });
  git(bare, ["init", "--bare", "-b", "main"]);
  git(repo, ["init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  writeFileSync(
    join(repo, "AGENTS.md"),
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n",
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["remote", "add", "origin", "https://github.com/org/demo.git"]);
  git(repo, ["push", bare, "HEAD:refs/heads/main"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", base]);
  git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  git(repo, ["checkout", "-b", "feat"]);
  writeFileSync(join(repo, "f1.txt"), "one\n");
  git(repo, ["add", "f1.txt"]);
  git(repo, ["commit", "-m", "c1"]);
  const head = git(repo, ["rev-parse", "HEAD"]);
  const assets = join(state, "assets.yaml");
  writeFileSync(assets, "preferences:\n  review:\n    cross_family_high_risk: false\n");
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AO_HOST_ID: "host-p9b1-r2",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  return { dir, repo, assets, base, head, env };
}

function runPy(args: readonly string[], cwd: string, env: Readonly<Record<string, string>>) {
  const res = spawnSync("python3", [ORCH, "land-check", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, AO_ENGINE: "python" },
  });
  return { exitCode: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function row(
  ref: string,
  base: string,
  head: string,
  runId: string,
  finding = false,
): Record<string, unknown> {
  return {
    event: "review-round",
    repo: "demo",
    ref,
    base,
    head,
    result: finding ? "findings" : "clean",
    ...(finding ? { findings: { correctness: 1 } } : {}),
    dirty: false,
    run_id: runId,
    evidence: ["diff-ok"],
    ts: "2026-12-25T10:00:00Z",
  };
}

function buildPolicy(fx: Fixture, ledger: string, a: ld.LandArgs, env = fx.env) {
  const parsed = parseAssets(readFileSync(fx.assets, "utf8"), fx.assets);
  assert.equal(parsed.ok, true);
  const assets = parsed.assets;
  const envO: NodeLandingEnv = { cwd: fx.repo, env, out: () => undefined };
  const readJson = nodeReadJson(env, fx.repo);
  const preFacts = nodePreflightFacts(envO, {
    repoDir: fx.repo,
    assets,
    emit: () => undefined,
    ledgerPath: ledger,
  });
  const li = ld.landingInputs({
    a,
    repoDir: fx.repo,
    ledgerRealpath: preFacts.realpath(ledger),
    assets,
    readJson,
    emit: () => undefined,
    facts: preFacts,
  });
  if ("rc" in li) throw new Error(`unexpected landingInputs stop: ${String(li.lastReason)}`);
  Object.assign(a, li.a);
  const polFacts = nodePolicyFacts(envO, {
    a,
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
    emit: () => undefined,
    receiptMode: li.receiptMode,
    localTip: li.localTip,
    loaded: li.loaded,
    facts: polFacts,
  });
  if ("rc" in lp) throw new Error(`unexpected landingPolicy stop: ${String(lp.lastReason)}`);
  return { lp, envO, git: nodeCheckoutGit(envO, fx.repo), preFacts };
}

void test("R2 G1 differential: alternate ref spellings and non-canonical --ref Defer pre-lock (0 locks/files)", () => {
  const fx = makeFixture();
  try {
    const cases: Array<[string, string, string, string]> = [
      ["hash-7-vs-PR-7", "PR-7", "#7", "PR-7"],
      ["url-7-vs-PR-7", "PR-7", "https://github.com/org/demo/pull/7", "PR-7"],
      ["bare-7-vs-PR-7", "PR-7", "7", "PR-7"],
      ["hash-item-1", "item-1", "#item-1", "item-1"],
      ["slash-item-1", "item-1", "/x/item-1", "item-1"],
      ["space-ref", "item 1", "item-1", "item-1"],
    ];
    for (const [label, cliRef, findingRef, cleanRef] of cases) {
      const pyDir = join(fx.dir, `py-${label}`);
      const tsDir = join(fx.dir, `ts-${label}`);
      mkdirSync(pyDir);
      mkdirSync(tsDir);
      const pyL = join(pyDir, "ledger.jsonl");
      const tsL = join(tsDir, "ledger.jsonl");
      const content =
        [
          JSON.stringify(row(findingRef, fx.base, fx.head, "r-bad", true)),
          JSON.stringify(row(cleanRef, fx.base, fx.head, "r-ok", false)),
        ].join("\n") + "\n";
      writeFileSync(pyL, content);
      writeFileSync(tsL, content);

      // Verify Python runs cleanly (holds on alternate/same-item finding or processes non-canonical ref)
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
      assert.equal(py.exitCode, 3, `${label}: Python expected rc=3 (got ${py.exitCode})`);

      const a: ld.LandArgs = {
        ref: cliRef,
        risk: "low",
        repo: fx.repo,
        base: fx.base,
        head: fx.head,
        assets: fx.assets,
        ledger: tsL,
      };
      const built = buildPolicy(fx, tsL, a);
      assert.throws(
        () => precheckEntries(tsL, a, built.lp, built.git, fx.env),
        Defer,
        `${label}: TS must Defer pre-lock instead of false-pass`,
      );
      assert.deepEqual(readdirSync(tsDir), ["ledger.jsonl"]);
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("R2 G2: URL --ref with empty ledger Defers pre-lock with 0 lockfiles/dirs", () => {
  const fx = makeFixture();
  try {
    const tsDir = join(fx.dir, "ts-url-empty");
    mkdirSync(tsDir);
    const tsL = join(tsDir, "ledger.jsonl");
    const a: ld.LandArgs = {
      ref: "https://github.com/org/demo/pull/7",
      risk: "low",
      repo: fx.repo,
      base: fx.base,
      head: fx.head,
      assets: fx.assets,
      ledger: tsL,
    };
    const built = buildPolicy(fx, tsL, a);
    assert.throws(() => precheckEntries(tsL, a, built.lp, built.git, fx.env), Defer);
    assert.deepEqual(readdirSync(tsDir), []);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("CRA audit: AO_DAEMON_STATE_STORE without explicit closing Defers pre-lock (no silent no-state-store/NO_CL)", () => {
  const fx = makeFixture();
  try {
    const tsDir = join(fx.dir, "ts-cra");
    mkdirSync(tsDir);
    const tsL = join(tsDir, "ledger.jsonl");
    writeFileSync(tsL, JSON.stringify(row("item-1", fx.base, fx.head, "r1", false)) + "\n");
    const storeEnv: Record<string, string> = {
      ...fx.env,
      AO_DAEMON_STATE_STORE: join(fx.dir, "daemon.sqlite"),
    };
    const a: ld.LandArgs = {
      ref: "item-1",
      risk: "low",
      repo: fx.repo,
      base: fx.base,
      head: fx.head,
      assets: fx.assets,
      ledger: tsL,
    };
    const built = buildPolicy(fx, tsL, a, storeEnv);
    // Without an explicit closing hook, precheckEntries MUST Defer pre-lock
    assert.throws(() => precheckEntries(tsL, a, built.lp, built.git, storeEnv), Defer);
    assert.deepEqual(readdirSync(tsDir), ["ledger.jsonl"]);
    // Direct defaultClosing MUST also Defer (never silently return "no-state-store")
    assert.throws(() => defaultClosing(built.envO, tsL, fx.repo), Defer);
    // nodePreflightFacts without explicit closing MUST Defer on reconcileMergedReceipt (never NO_CL)
    assert.throws(() => built.preFacts.reconcileMergedReceipt(a), Defer);
    const offline = buildPolicy(fx, tsL, a, { ...storeEnv, AO_NO_DAEMON: "1" });
    assert.throws(() => offline.preFacts.reconcileMergedReceipt(a), Defer);
    assert.deepEqual(readdirSync(tsDir), ["ledger.jsonl"]);
    // With explicit hasClosing=true, precheckEntries succeeds
    assert.doesNotThrow(() => precheckEntries(tsL, a, built.lp, built.git, storeEnv, true));
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
