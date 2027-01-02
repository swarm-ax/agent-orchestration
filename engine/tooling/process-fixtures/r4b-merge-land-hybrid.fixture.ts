// Adenda 4 fixture: verifies AO_ENGINE=hybrid `review-round --merge-from --land` yields to Python
// with 0 writes, 0 adapter calls, and 0 git filter/merge-driver invocations before hand-off.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { testCliEntry } from "../test-cli-entry.ts";
import {
  parsePyStubCalls,
  writeLandingShellAdapter,
  writePythonStubs,
} from "./landing-shell-stubs.fixture.ts";
import {
  BRIDGE_PY,
  git,
  makeCaseFixture,
  ORCH,
  parseLedgerDelta,
  prepareAutoMergeReview,
  REF,
  TIMEOUT_MS,
} from "./r4b-activation.fixture.ts";

const NATIVE_BIN = process.env.AO_TEST_NATIVE_BIN;

type YieldSnap = {
  ledgerExists: boolean;
  ledgerBytes: string | null;
  gatesExists: boolean;
  receiptExists: boolean;
  opsLog: string;
  gitSpyLog: string;
  refs: string;
  status: string;
};

function installGitSpyConfig(repo: string, spyLog: string): void {
  const q = JSON.stringify(spyLog);
  git(repo, ["config", "filter.spy.clean", `sh -c 'printf "clean\\n" >> ${q}; exec cat'`]);
  git(repo, ["config", "filter.spy.smudge", `sh -c 'printf "smudge\\n" >> ${q}; exec cat'`]);
  git(repo, ["config", "merge.spydriver.driver", `sh -c 'printf "merge\\n" >> ${q}; exit 0'`]);
}

function repoState(repo: string): { refs: string; status: string } {
  return {
    refs: git(repo, ["show-ref"]),
    status: git(repo, ["status", "--porcelain=v1", "-uall"]),
  };
}

function writeSnapshotScript(scriptPath: string): void {
  writeFileSync(
    scriptPath,
    [
      "import json, os, pathlib, subprocess",
      'def rd(p): return pathlib.Path(p).read_text("utf-8") if os.path.exists(p) else None',
      'ops_log = rd(os.environ["AO_SPY_OPS"]) or ""',
      'git_spy_log = rd(os.environ["AO_SPY_GIT"]) or ""',
      'ledger_path = os.environ["AO_SPY_LEDGER"]',
      "ledger_exists = os.path.exists(ledger_path)",
      "ledger_bytes = rd(ledger_path)",
      'gates_exists = os.path.exists(ledger_path + ".gates.json")',
      'receipt_exists = os.path.exists(os.environ["AO_SPY_RECEIPT"])',
      'repo = os.environ["AO_SPY_REPO"]',
      'refs = subprocess.check_output(["git", "--no-optional-locks", "show-ref"], cwd=repo, text=True).strip()',
      'status = subprocess.check_output(["git", "--no-optional-locks", "status", "--porcelain=v1", "-uall"], cwd=repo, text=True).strip()',
      "snap = {",
      '  "ledgerExists": ledger_exists,',
      '  "ledgerBytes": ledger_bytes,',
      '  "gatesExists": gates_exists,',
      '  "receiptExists": receipt_exists,',
      '  "opsLog": ops_log,',
      '  "gitSpyLog": git_spy_log,',
      '  "refs": refs,',
      '  "status": status,',
      "}",
      'pathlib.Path(os.environ["AO_SPY_OUT"]).write_text(json.dumps(snap), "utf-8")',
      "",
    ].join("\n"),
    "utf8",
  );
}

export function assertMergeFromLandHybrid(t: TestContext, mode: "node" | "native"): void {
  const fx = makeCaseFixture(t);
  const { base1, merged, oldBase, oldHead, seedRows } = prepareAutoMergeReview(fx, {
    withSpyAttributes: true,
  });
  const seed = seedRows.map((row) => JSON.stringify(row) + "\n").join("");
  const pyBin = spawnSync("which", ["python3"], { encoding: "utf8" }).stdout.trim();
  assert.ok(pyBin !== "", "python3 must be available on PATH");

  const makeClone = (label: string) => {
    const dir = join(fx.work, `adenda4-${label}`);
    const [repo, home, state, stubBin] = [
      join(dir, "repo"),
      join(dir, "home"),
      join(dir, "state"),
      join(dir, "py-stub-bin"),
    ];
    for (const d of [home, state]) mkdirSync(d, { recursive: true });
    cpSync(fx.repo, repo, { recursive: true });
    const [ledger, receipt, forge, ops, adapter, spyLog, pyLog, snapFile, snapScript] = [
      join(dir, "ledger.jsonl"),
      join(dir, "receipt.json"),
      join(dir, "forge-state.json"),
      join(dir, "adapter-ops.log"),
      join(dir, "landing-adapter.sh"),
      join(dir, "git-spy.log"),
      join(dir, "python-called.log"),
      join(dir, "pre-yield.json"),
      join(dir, "snap.py"),
    ];
    installGitSpyConfig(repo, spyLog);
    writeFileSync(ledger, seed);
    writeFileSync(ops, "");
    writeFileSync(spyLog, "");
    writeFileSync(
      forge,
      JSON.stringify({
        repo: "github.com/org/demo",
        target: REF,
        base: base1,
        head: merged,
        base_ref: "main",
        draft: false,
        merge_queue: false,
        checks: [{ name: "Validate", status: "passed", required: true }],
      }),
    );
    writeLandingShellAdapter(adapter, forge, ops, merged);
    writeSnapshotScript(snapScript);
    const cliArgs = [
      "review-round",
      "--ref",
      REF,
      "--run-id",
      "r-merge-land",
      "--result",
      "clean",
      "--evidence",
      "merge:clean",
      "--base",
      base1,
      "--head",
      merged,
      "--merge-from",
      `${oldBase}..${oldHead}`,
      "--reviewer",
      "pool-b:engine-b@high",
      "--implementer",
      "engine-a",
      "--repo-dir",
      repo,
      "--land",
      "--risk",
      "low",
      "--adapter",
      adapter,
      "--target",
      REF,
      "--ledger",
      ledger,
      "--assets",
      fx.assets,
      "--catalog",
      join(fx.dir, "catalog.yaml"),
    ];
    const pre = repoState(repo);
    // Clear spy log after capturing `pre` so initial stat-cache refresh on cpSync is not attributed to TS.
    writeFileSync(spyLog, "");
    return {
      dir,
      repo,
      home,
      state,
      stubBin,
      ledger,
      receipt,
      ops,
      spyLog,
      pyLog,
      snapFile,
      snapScript,
      cliArgs,
      pre,
    };
  };

  const pyFx = makeClone("python");
  const hybFx = makeClone("hybrid");
  assert.deepEqual(hybFx.pre, pyFx.pre, "cloned fixtures must have identical git state");

  const pyRes = spawnSync(pyBin, ["-B", ORCH, ...pyFx.cliArgs], {
    cwd: pyFx.repo,
    encoding: "utf8",
    input: "",
    timeout: TIMEOUT_MS,
    env: { ...fx.env, HOME: pyFx.home, XDG_STATE_HOME: pyFx.state, AO_ENGINE: "python" },
  });
  assert.ifError(pyRes.error);

  writePythonStubs(hybFx.stubBin, hybFx.pyLog, {
    delegateTo: pyBin,
    preYieldHook: [
      `if [ ! -e ${JSON.stringify(hybFx.snapFile)} ]; then`,
      `  ${JSON.stringify(pyBin)} ${JSON.stringify(hybFx.snapScript)}`,
      "fi",
    ].join("\n"),
  });
  const [execFile, execArgs] =
    mode === "native"
      ? [String(NATIVE_BIN), hybFx.cliArgs]
      : [process.execPath, [testCliEntry(), ...hybFx.cliArgs]];
  const hybRes = spawnSync(execFile, execArgs, {
    cwd: hybFx.repo,
    encoding: "utf8",
    input: "",
    timeout: TIMEOUT_MS,
    env: {
      ...fx.env,
      HOME: hybFx.home,
      XDG_STATE_HOME: hybFx.state,
      AO_ENGINE: "hybrid",
      AO_ENGINE_SHADOW: "0",
      PATH: `${hybFx.stubBin}:${fx.env.PATH ?? "/usr/bin:/bin"}`,
      AO_SPY_REPO: hybFx.repo,
      AO_SPY_LEDGER: hybFx.ledger,
      AO_SPY_RECEIPT: hybFx.receipt,
      AO_SPY_OPS: hybFx.ops,
      AO_SPY_GIT: hybFx.spyLog,
      AO_SPY_OUT: hybFx.snapFile,
    },
  });
  assert.ifError(hybRes.error);

  // 1. Pre-yield invariants: 0 writes, 0 adapter calls, 0 git filter/driver runs before Python starts.
  assert.equal(existsSync(hybFx.snapFile), true, "python shim must capture pre-yield snapshot");
  const snap = JSON.parse(readFileSync(hybFx.snapFile, "utf8")) as YieldSnap;
  assert.equal(snap.ledgerExists, true, "seeded ledger must exist before yielding");
  assert.equal(snap.ledgerBytes, seed, "ledger must be byte-identical before yielding");
  assert.equal(snap.gatesExists, false, "gates sidecar must not exist before yielding");
  assert.equal(snap.receiptExists, false, "receipt must not exist before yielding");
  assert.equal(snap.opsLog, "", "0 adapter calls allowed before yielding to Python");
  assert.equal(snap.gitSpyLog, "", "0 git filter/merge-driver calls allowed before yielding");
  assert.equal(snap.refs, hybFx.pre.refs, "0 ref mutations allowed before yielding");
  assert.equal(snap.status, hybFx.pre.status, "0 working tree mutations allowed before yielding");

  // 2. Python executed exactly once with exact NUL-delimited argv tokens.
  const calls = parsePyStubCalls(hybFx.pyLog);
  assert.deepEqual(
    calls,
    [[join(hybFx.stubBin, "python3"), "-I", BRIDGE_PY, "--cli", ...hybFx.cliArgs]],
    `unexpected Python shim argv: ${JSON.stringify(calls)}`,
  );

  // 3. Final outcome & artifacts match running Python alone on the cloned fixture.
  const norm = (s: string, dir: string) => s.replaceAll(dir, "<DIR>");
  assert.equal(
    hybRes.status,
    pyRes.status,
    `rc mismatch\nhybrid:\n${hybRes.stdout}${hybRes.stderr}\npython:\n${pyRes.stdout}${pyRes.stderr}`,
  );
  assert.equal(norm(hybRes.stdout, hybFx.dir), norm(pyRes.stdout, pyFx.dir), "stdout mismatch");
  assert.equal(norm(hybRes.stderr, hybFx.dir), norm(pyRes.stderr, pyFx.dir), "stderr mismatch");
  assert.deepEqual(
    parseLedgerDelta(hybFx.ledger, seed, true).delta,
    parseLedgerDelta(pyFx.ledger, seed, true).delta,
    "ledger delta mismatch",
  );
  assert.deepEqual(repoState(hybFx.repo), repoState(pyFx.repo), "post-run git state mismatch");
  assert.equal(
    norm(readFileSync(hybFx.ops, "utf8"), hybFx.dir),
    norm(readFileSync(pyFx.ops, "utf8"), pyFx.dir),
    "adapter opsLog mismatch",
  );
}
