// R1 regression tests (F1-F6) for B7a P9b1 node-facts and node-reviews adapters (#617).
// Verifies real-Python parity / pre-lock Defer on F1 (followups / --clear-followup), F2 (corrupt
// ledger & repo: null), F3 (foreign repo vs declared Repo-name), F4 (nested revalidation chain
// state writing merges:["NEW"] instead of ["OLD"]), F5 (live attestation pre-lock Defer), and
// F6 (unresolvable base, missing --head with prior review, and review.chain_plan: advisory).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { parseAssets, parseYaml, type YamlMap } from "../../core/entry.ts";
import { Defer } from "../review/report-text.ts";
import {
  nodeApprovedLanding,
  nodeCheckoutGit,
  nodePolicyFacts,
  nodePreflightFacts,
  nodeReadJson,
  nodeReviewApproval,
  nodeReviewEvidence,
  p9a,
  precheckEntries,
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

interface Fixture {
  readonly dir: string;
  readonly repo: string;
  readonly base: string;
  readonly head1: string;
  readonly head2: string;
  readonly env: Readonly<Record<string, string>>;
}

function makeFixture(policyMd: string): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "p9b1-r1-"));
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
  writeFileSync(join(repo, "AGENTS.md"), policyMd);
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
  const head1 = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "f2.txt"), "two\n");
  git(repo, ["add", "f2.txt"]);
  git(repo, ["commit", "-m", "c2"]);
  const head2 = git(repo, ["rev-parse", "HEAD"]);
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AO_HOST_ID: "host-p9b1-r1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  return { dir, repo, base, head1, head2, env };
}

function runPy(args: readonly string[], cwd: string, env: Readonly<Record<string, string>>) {
  const res = spawnSync("python3", [ORCH, "land-check", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, AO_ENGINE: "python" },
  });
  return { exitCode: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function cleanRow(repo: string | null, ref: string, base: string, head: string, runId: string) {
  return {
    event: "review-round",
    repo,
    ref,
    base,
    head,
    result: "clean",
    dirty: false,
    run_id: runId,
    evidence: ["diff-ok"],
    ts: "2026-12-25T10:00:00Z",
  };
}

function makeLedgerPair(root: string, tag: string, content: string) {
  const pyDir = join(root, `py-${tag}`);
  const tsDir = join(root, `ts-${tag}`);
  mkdirSync(pyDir);
  mkdirSync(tsDir);
  const pyL = join(pyDir, "ledger.jsonl");
  const tsL = join(tsDir, "ledger.jsonl");
  writeFileSync(pyL, content);
  writeFileSync(tsL, content);
  return { pyL, tsL, tsDir };
}

function buildPolicy(fx: Fixture, assetsPath: string, ledger: string, a: ld.LandArgs) {
  const parsed = parseAssets(readFileSync(assetsPath, "utf8"), assetsPath);
  assert.equal(parsed.ok, true);
  const assets = parsed.assets;
  const envO: NodeLandingEnv = { cwd: fx.repo, env: fx.env, out: () => undefined };
  const readJson = nodeReadJson(fx.env, fx.repo);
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
    emit: () => undefined,
    receiptMode: li.receiptMode,
    localTip: li.localTip,
    loaded: li.loaded,
    facts: polFacts,
  });
  if ("rc" in lp) throw new Error(`unexpected landingPolicy stop: ${String(lp.lastReason)}`);
  return { lp, li, assets, envO, git: nodeCheckoutGit(envO, fx.repo) };
}

void test("F1: followups pass the read-only ledger precheck while clear-followup defers", () => {
  const fx = makeFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    const assetsPath = join(fx.dir, "state/assets-f1.yaml");
    writeFileSync(
      assetsPath,
      [
        "preferences:",
        "  review:",
        "    cross_family_high_risk: false",
        "followups:",
        "  - ref: current-task",
        "    kind: preferred-review",
        '    needs: "openai:gpt-5"',
      ].join("\n") + "\n",
    );
    const content = JSON.stringify(cleanRow("demo", "item-1", fx.base, fx.head2, "r1")) + "\n";
    const { pyL, tsL, tsDir } = makeLedgerPair(fx.dir, "f1", content);
    const cli = (risk: string, ledger: string, extra: readonly string[] = []) => [
      "--ref",
      "item-1",
      "--risk",
      risk,
      "--repo-dir",
      fx.repo,
      "--base",
      fx.base,
      "--head",
      fx.head2,
      "--assets",
      assetsPath,
      "--ledger",
      ledger,
      ...extra,
    ];

    assert.equal(runPy(cli("high", pyL), fx.repo, fx.env).exitCode, 3);
    const aHi: ld.LandArgs = {
      ref: "item-1",
      risk: "high",
      repo: fx.repo,
      base: fx.base,
      head: fx.head2,
      assets: assetsPath,
      ledger: tsL,
    };
    const builtHi = buildPolicy(fx, assetsPath, tsL, aHi);
    precheckEntries(tsL, aHi, builtHi.lp, builtHi.git);
    assert.deepEqual(readdirSync(tsDir), ["ledger.jsonl"]);

    assert.equal(
      runPy(cli("low", pyL, ["--clear-followup", "owner approved"]), fx.repo, fx.env).exitCode,
      3,
    );
    const aClr: ld.LandArgs = { ...aHi, risk: "low", clear_followup: "owner approved" };
    const builtClr = buildPolicy(fx, assetsPath, tsL, aClr);
    assert.throws(() => precheckEntries(tsL, aClr, builtClr.lp, builtClr.git), Defer);
    assert.deepEqual(readdirSync(tsDir), ["ledger.jsonl"]);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("F2 & F3 differential: corrupt ledger, repo: null findings, and foreign repo under Repo-name hold in Python and fail pre-lock in TS", () => {
  const fx = makeFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    const assetsPath = join(fx.dir, "state/assets-f23.yaml");
    writeFileSync(assetsPath, "preferences:\n  review:\n    cross_family_high_risk: false\n");
    const okLine = JSON.stringify(cleanRow("demo", "item-1", fx.base, fx.head2, "r1"));
    const nullFinding = JSON.stringify({
      ...cleanRow(null, "item-1", fx.base, fx.head2, "r-null"),
      result: "findings",
      findings: { correctness: 1 },
    });
    const zzzLine = JSON.stringify(cleanRow("zzz", "item-1", fx.base, fx.head2, "r-zzz"));
    const cases: Array<[string, string]> = [
      ["corrupt-json", `{nope\n${okLine}\n`],
      ["corrupt-array", `[1]\n${okLine}\n`],
      ["repo-null-finding", `${nullFinding}\n${okLine}\n`],
      ["foreign-repo-zzz", `${zzzLine}\n`],
    ];
    for (const [label, content] of cases) {
      const { pyL, tsL, tsDir } = makeLedgerPair(fx.dir, label, content);
      const py = runPy(
        [
          "--ref",
          "item-1",
          "--risk",
          "low",
          "--repo-dir",
          fx.repo,
          "--base",
          fx.base,
          "--head",
          fx.head2,
          "--assets",
          assetsPath,
          "--ledger",
          pyL,
        ],
        fx.repo,
        fx.env,
      );
      assert.equal(py.exitCode, 3, `${label}: Python must hold (got ${py.exitCode}: ${py.stdout})`);
      const a: ld.LandArgs = {
        ref: "item-1",
        risk: "low",
        repo: fx.repo,
        base: fx.base,
        head: fx.head2,
        assets: assetsPath,
        ledger: tsL,
      };
      const built = buildPolicy(fx, assetsPath, tsL, a);
      assert.throws(
        () => precheckEntries(tsL, a, built.lp, built.git),
        label.startsWith("corrupt")
          ? (e: unknown) =>
              e instanceof Error && e.message.includes("repair malformed review ledger row")
          : Defer,
      );
      assert.deepEqual(readdirSync(tsDir), ["ledger.jsonl"]);
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("F4: nested revalidation inside nodeApprovedLanding writes merges:['NEW'] instead of ['OLD']", () => {
  const dir = mkdtempSync(join(tmpdir(), "p9b1-f4-"));
  try {
    const ledger = join(dir, "ledger.jsonl");
    const shaA = "a".repeat(40);
    const shaB = "b".repeat(40);
    writeFileSync(ledger, JSON.stringify(cleanRow("demo", "item-1", shaA, shaB, "rev-1")) + "\n");
    const emptyAssets = parseYaml("") as YamlMap;
    const envO: NodeLandingEnv = {
      cwd: dir,
      env: { HOME: dir, AO_HOST_ID: "host-f4" },
      out: () => undefined,
      clock: { monotonic: () => 100 },
      sleep: () => undefined,
    };
    const gate: GateLike = {
      landingDecision: null,
      deferReminder: () => undefined,
      hold: () => 3,
      recordPassed: () => undefined,
    };
    const lp = {
      repo: "demo",
      ref: "item-1",
      names: new Set(["demo"]),
      trustedNames: new Set(["demo"]),
      aliases: new Map(),
      fixedRepo: false,
      queue: false,
      signal: "none",
      required: false,
      highRisk: false,
      approvalAssets: emptyAssets,
      options: { max_rounds: 3 },
      now: { ms: Date.parse("2026-12-25T10:00:00Z"), offsetMinutes: 0 },
      legacyItemRef: null,
    } as unknown as RC["pol"]["lp"];
    const a: Record<string, unknown> = {
      ref: "item-1",
      risk: "low",
      base: shaA,
      head: shaB,
      repo_dir: dir,
      ledger,
    };
    const pre: PreSlice = {
      repoDir: dir,
      assetsPath: join(dir, "assets.yaml"),
      catalogPath: "",
      ledgerPath: ledger,
      gate,
      replay: { ...a },
      clearing: false,
      li: { targetTip: null, localTip: null, localRemote: null } as unknown as PreSlice["li"],
      prepared: null,
      landingPreflight: null,
      decidedAssets: { decided: "", read: () => "" },
      assets: emptyAssets,
      grants: new Map(),
      gateInputs: {},
    };
    const mockGit: RC["git"] = (args) => {
      const last = args.at(-1) ?? "";
      const sha =
        args.includes("rev-parse") && args.includes("--verify")
          ? last.startsWith(shaA)
            ? shaA
            : last.startsWith(shaB)
              ? shaB
              : ""
          : "";
      const out = sha ? `${sha}\n` : "";
      return {
        code: sha ? 0 : 1,
        stdout: out,
        stderr: "",
        text: out,
        stdoutBytes: Buffer.from(out),
      };
    };
    const written: Array<Record<string, unknown>> = [];
    const tracker = p9a.createRevalidatedChainState(a);
    let rev = [1, 1, 1];
    const rcBase: RC = {
      o: envO,
      a,
      pre,
      pol: { ledgerPath: ledger, lp, parsed: {} },
      git: mockGit,
      exec: () => ({ kind: "exit", status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
      recheck: { lock: (_dl, work) => work(), revision: () => rev, refreshLocked: () => undefined },
      appendMC: (_lp, entry) => void written.push(entry),
      chainTracker: tracker,
    };
    const ev = nodeReviewEvidence(rcBase, null, () => undefined);
    if (typeof ev === "number") throw new Error("expected evidence");
    const app = nodeReviewApproval(rcBase, ev, null, () => undefined);
    if (typeof app === "number") throw new Error("expected approval");

    // Mid-flight ledger revision change triggers _revalidate_ledger_decision -> nested nodeApprovedLanding
    a["_landing_evidence_revision"] = [1, 1, 1];
    rev = [1, 2, 2];
    a["_revalidate_ledger_decision"] = () => {
      const nestedRc: RC = { ...rcBase, a: { ...a, _revalidate_only: true } };
      nodeApprovedLanding(
        nestedRc,
        { ...ev, chain: { merges: ["NEW"] } },
        app,
        [null, null],
        () => undefined,
      );
      return null;
    };
    const code = nodeApprovedLanding(
      rcBase,
      { ...ev, chain: { merges: ["OLD"] } },
      app,
      [null, null],
      () => undefined,
    );
    assert.equal(code, 0);
    assert.equal(written.length, 1);
    assert.deepEqual(written[0]?.["merges"], ["NEW"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("F5 & F6 differential: live attestation, unresolvable base, missing --head with prior review, and chain_plan: advisory Defer pre-lock", () => {
  const fx = makeFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    const assetsPath = join(fx.dir, "state/assets-f56.yaml");
    writeFileSync(assetsPath, "preferences:\n  review:\n    cross_family_high_risk: false\n");
    const content = JSON.stringify(cleanRow("demo", "item-1", fx.base, fx.head1, "r-prev")) + "\n";
    const { pyL, tsL, tsDir } = makeLedgerPair(fx.dir, "f56", content);
    const aLive: ld.LandArgs = {
      ref: "item-1",
      risk: "low",
      repo: fx.repo,
      base: fx.base,
      head: fx.head2,
      assets: assetsPath,
      ledger: tsL,
    };
    const builtLive = buildPolicy(fx, assetsPath, tsL, aLive);
    assert.throws(
      () =>
        precheckEntries(tsL, aLive, { ...builtLive.lp, signal: "status:review" }, builtLive.git),
      Defer,
    );

    const cli = (base: string, assets: string, head?: string) => [
      "--ref",
      "item-1",
      "--risk",
      "low",
      "--repo-dir",
      fx.repo,
      "--base",
      base,
      ...(head !== undefined ? ["--head", head] : []),
      "--assets",
      assets,
      "--ledger",
      pyL,
    ];
    for (const badBase of [fx.base.slice(0, 7), "HEAD", "f".repeat(40)]) {
      assert.equal(runPy(cli(badBase, assetsPath, fx.head2), fx.repo, fx.env).exitCode, 3);
      assert.throws(
        () => precheckEntries(tsL, { ...aLive, base: badBase }, builtLive.lp, builtLive.git),
        Defer,
      );
    }

    const pyDelta = runPy(cli(fx.base, assetsPath), fx.repo, fx.env);
    assert.equal(pyDelta.exitCode, 3);
    assert.ok(pyDelta.stdout.includes("--delta-from"));
    const aNoHead: ld.LandArgs = {
      ref: "item-1",
      risk: "low",
      repo: fx.repo,
      base: fx.base,
      assets: assetsPath,
      ledger: tsL,
    };
    assert.doesNotThrow(() => precheckEntries(tsL, aNoHead, builtLive.lp, builtLive.git));

    const advAssets = join(fx.dir, "state/assets-adv.yaml");
    writeFileSync(
      advAssets,
      "preferences:\n  review:\n    cross_family_high_risk: false\n    chain_plan: advisory\n",
    );
    const pyAdv = runPy(cli(fx.base, advAssets, fx.head2), fx.repo, fx.env);
    assert.equal(pyAdv.exitCode, 3);
    assert.ok(pyAdv.stdout.includes("review plan:"));
    const aAdv: ld.LandArgs = { ...aLive, assets: advAssets };
    const builtAdv = buildPolicy(fx, advAssets, tsL, aAdv);
    assert.throws(() => precheckEntries(tsL, aAdv, builtAdv.lp, builtAdv.git), Defer);
    assert.deepEqual(readdirSync(tsDir), ["ledger.jsonl"]);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
