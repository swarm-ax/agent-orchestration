// Adenda 4 fixture: verifies AO_ENGINE=hybrid `review-round --merge-from --land` yields to Python
// with 0 writes, 0 adapter calls, and 0 git filter/merge-driver invocations before hand-off.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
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
const ENGINE_CALL_RE =
  /^agent-orchestration\/engine-calls\/engine-calls-\d{4}-\d{2}-\d{2}\.jsonl$/u;
const CASE_EXCLUDED = new Set([
  "repo",
  "home",
  "state",
  "py-stub-bin",
  "snap.py",
  "pre-yield.json",
  "python-called.log",
  "git-spy.log",
  "adapter-ops.log",
]);

type TreeEntries = Record<string, string>;
type YieldSnap = {
  ledgerExists: boolean;
  ledgerSha256: string | null;
  stateTree: TreeEntries;
  homeTree: TreeEntries;
  caseTree: TreeEntries;
  opsLog: string;
  gitSpyLog: string;
  refs: string;
  headSym: string;
  headSha: string;
  status: string;
};

type RepoState = { refs: string; headSym: string; headSha: string; status: string };

const sha256Hex = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

function installGitSpyConfig(repo: string, spyLog: string): void {
  const q = JSON.stringify(spyLog);
  git(repo, ["config", "filter.spy.clean", `sh -c 'printf "clean\\n" >> ${q}; exec cat'`]);
  git(repo, ["config", "filter.spy.smudge", `sh -c 'printf "smudge\\n" >> ${q}; exec cat'`]);
  git(repo, ["config", "merge.spydriver.driver", `sh -c 'printf "merge\\n" >> ${q}; exit 0'`]);
}

function makeConflictCommit(repo: string, parent: string, text: string, msg: string): string {
  const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: repo,
    input: text,
    encoding: "utf8",
  });
  assert.equal(blob.status, 0, blob.stderr);
  const sha = blob.stdout.trim();
  const entries = git(repo, ["ls-tree", parent])
    .split("\n")
    .filter(Boolean)
    .map((line) => (line.endsWith("\tfeat.txt") ? `100644 blob ${sha}\tfeat.txt` : line))
    .join("\n");
  const tree = spawnSync("git", ["mktree"], { cwd: repo, input: entries + "\n", encoding: "utf8" });
  assert.equal(tree.status, 0, tree.stderr);
  return git(repo, ["commit-tree", tree.stdout.trim(), "-p", parent, "-m", msg]);
}

/** Positive control: proves clean, smudge, and merge-driver spies all fire before truncating. */
function verifyGitSpiesArmed(repo: string, parent: string, spyLog: string): void {
  writeFileSync(spyLog, "");
  const clean = spawnSync("git", ["hash-object", "--path=feat.txt", "--stdin"], {
    cwd: repo,
    input: "probe\n",
    encoding: "utf8",
  });
  assert.equal(clean.status, 0, clean.stderr);
  const smudge = spawnSync("git", ["cat-file", "--filters", "HEAD:feat.txt"], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(smudge.status, 0, smudge.stderr);
  const left = makeConflictCommit(repo, parent, "left conflict\n", "left");
  const right = makeConflictCommit(repo, parent, "right conflict\n", "right");
  const merge = spawnSync("git", ["merge-tree", "--write-tree", left, right], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.ok(merge.status === 0 || merge.status === 1, merge.stderr);
  const logged = readFileSync(spyLog, "utf8").split("\n").filter(Boolean);
  for (const kind of ["clean", "smudge", "merge"] as const) {
    assert.ok(
      logged.includes(kind),
      `git spy positive control failed: expected "${kind}" in ${JSON.stringify(logged)}`,
    );
  }
}

function snapshotTree(root: string, excludeTop?: ReadonlySet<string>): TreeEntries {
  const out: TreeEntries = {};
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (rel === "" && excludeTop?.has(name) === true) continue;
      const full = join(dir, name);
      const next = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full, next);
      else if (st.isSymbolicLink()) out[next] = `SYMLINK:${readlinkSync(full)}`;
      else out[next] = sha256Hex(readFileSync(full));
    }
  };
  if (existsSync(root)) walk(root, "");
  return out;
}

function repoState(repo: string): RepoState {
  const sym = spawnSync("git", ["--no-optional-locks", "symbolic-ref", "-q", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
  });
  return {
    refs: git(repo, ["--no-optional-locks", "show-ref", "--head"]),
    headSym: sym.status === 0 ? sym.stdout.trim() : "DETACHED",
    headSha: git(repo, ["--no-optional-locks", "rev-parse", "HEAD"]),
    status: git(repo, ["--no-optional-locks", "status", "--porcelain=v1", "-uall"]),
  };
}

function writeSnapshotScript(scriptPath: string): void {
  writeFileSync(
    scriptPath,
    [
      "import hashlib, json, os, pathlib, subprocess",
      'def rd_text(p): return pathlib.Path(p).read_text("utf-8") if os.path.exists(p) else ""',
      "def tree(root, excl=()):",
      "  out = {}",
      "  if not os.path.exists(root): return out",
      "  for dp, dns, fns in os.walk(root):",
      "    rel = os.path.relpath(dp, root)",
      '    if rel == ".":',
      "      dns[:] = sorted(d for d in dns if d not in excl)",
      "      fns = sorted(f for f in fns if f not in excl)",
      "    else:",
      "      dns.sort(); fns.sort()",
      "    for name in fns:",
      "      full = os.path.join(dp, name)",
      '      key = name if rel == "." else rel + "/" + name',
      "      if os.path.islink(full):",
      '        out[key] = "SYMLINK:" + os.readlink(full)',
      "      else:",
      "        out[key] = hashlib.sha256(pathlib.Path(full).read_bytes()).hexdigest()",
      "  return out",
      'ops_log = rd_text(os.environ["AO_SPY_OPS"])',
      'git_spy_log = rd_text(os.environ["AO_SPY_GIT"])',
      'ledger_path = pathlib.Path(os.environ["AO_SPY_LEDGER"])',
      "ledger_exists = ledger_path.exists()",
      "ledger_sha = hashlib.sha256(ledger_path.read_bytes()).hexdigest() if ledger_exists else None",
      'excl = tuple(json.loads(os.environ["AO_SPY_EXCL"]))',
      'state_tree = tree(os.environ["AO_SPY_STATE"])',
      'home_tree = tree(os.environ["AO_SPY_HOME"])',
      'case_tree = tree(os.environ["AO_SPY_CASE"], excl)',
      'repo = os.environ["AO_SPY_REPO"]',
      'refs = subprocess.check_output(["git", "--no-optional-locks", "show-ref", "--head"], cwd=repo, text=True).strip()',
      'sym = subprocess.run(["git", "--no-optional-locks", "symbolic-ref", "-q", "HEAD"], cwd=repo, text=True, capture_output=True)',
      'head_sym = sym.stdout.strip() if sym.returncode == 0 else "DETACHED"',
      'head_sha = subprocess.check_output(["git", "--no-optional-locks", "rev-parse", "HEAD"], cwd=repo, text=True).strip()',
      'status = subprocess.check_output(["git", "--no-optional-locks", "status", "--porcelain=v1", "-uall"], cwd=repo, text=True).strip()',
      "snap = {",
      '  "ledgerExists": ledger_exists,',
      '  "ledgerSha256": ledger_sha,',
      '  "stateTree": state_tree,',
      '  "homeTree": home_tree,',
      '  "caseTree": case_tree,',
      '  "opsLog": ops_log,',
      '  "gitSpyLog": git_spy_log,',
      '  "refs": refs,',
      '  "headSym": head_sym,',
      '  "headSha": head_sha,',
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
  const seedSha256 = sha256Hex(Buffer.from(seed, "utf8"));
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
    const [ledger, forge, ops, adapter, spyLog, pyLog, snapFile, snapScript] = [
      join(dir, "ledger.jsonl"),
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
    const preStateTree = snapshotTree(state);
    const preHomeTree = snapshotTree(home);
    const preCaseTree = snapshotTree(dir, CASE_EXCLUDED);
    // Clear spy log after `pre` so initial cpSync stat-cache refresh is not attributed to TS.
    writeFileSync(spyLog, "");
    return {
      dir,
      repo,
      home,
      state,
      stubBin,
      ledger,
      ops,
      spyLog,
      pyLog,
      snapFile,
      snapScript,
      cliArgs,
      pre,
      preStateTree,
      preHomeTree,
      preCaseTree,
    };
  };

  const pyFx = makeClone("python");
  const hybFx = makeClone("hybrid");
  assert.deepEqual(hybFx.pre, pyFx.pre, "cloned fixtures must have identical git state");

  // Positive control: prove clean, smudge, and merge-driver spies all fire before truncating.
  verifyGitSpiesArmed(hybFx.repo, oldHead, hybFx.spyLog);
  writeFileSync(hybFx.spyLog, "");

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
      AO_SPY_STATE: hybFx.state,
      AO_SPY_HOME: hybFx.home,
      AO_SPY_CASE: hybFx.dir,
      AO_SPY_EXCL: JSON.stringify([...CASE_EXCLUDED]),
      AO_SPY_OPS: hybFx.ops,
      AO_SPY_GIT: hybFx.spyLog,
      AO_SPY_OUT: hybFx.snapFile,
    },
  });
  assert.ifError(hybRes.error);

  // 1. Pre-yield invariants: exact bytes across ledger/state/home/case dirs, HEAD, refs, adapter, git spies.
  assert.equal(existsSync(hybFx.snapFile), true, "python shim must capture pre-yield snapshot");
  const snap = JSON.parse(readFileSync(hybFx.snapFile, "utf8")) as YieldSnap;
  assert.equal(snap.ledgerExists, true, "seeded ledger must exist before yielding");
  assert.equal(snap.ledgerSha256, seedSha256, "ledger must be byte-identical before yielding");
  const extraState = Object.keys(snap.stateTree).filter(
    (key) => !Object.hasOwn(hybFx.preStateTree, key),
  );
  for (const [key, digest] of Object.entries(hybFx.preStateTree)) {
    assert.equal(snap.stateTree[key], digest, `$XDG_STATE_HOME/${key} changed before yielding`);
  }
  assert.equal(
    extraState.length === 1 && ENGINE_CALL_RE.test(extraState[0] ?? ""),
    true,
    `$XDG_STATE_HOME changed unexpectedly before yielding: ${JSON.stringify(extraState)}`,
  );
  const callRows = readFileSync(join(hybFx.state, extraState[0] ?? ""), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { command?: string; defer?: string });
  assert.equal(callRows.length, 1, `expected 1 engine-calls row, got ${callRows.length}`);
  const [callRow] = callRows;
  assert.ok(callRow !== undefined, "expected engine-calls row");
  assert.equal(callRow.command, "review-round");
  assert.equal(callRow.defer, "stage not approved");
  assert.deepEqual(snap.homeTree, hybFx.preHomeTree, "$HOME changed before yielding");
  assert.deepEqual(snap.caseTree, hybFx.preCaseTree, "case state dir changed before yielding");
  assert.equal(snap.opsLog, "", "0 adapter calls allowed before yielding to Python");
  assert.equal(snap.gitSpyLog, "", "0 git filter/merge-driver calls allowed before yielding");
  assert.equal(snap.headSym, hybFx.pre.headSym, "HEAD symbolic target changed before yielding");
  assert.equal(snap.headSha, hybFx.pre.headSha, "HEAD SHA changed before yielding");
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
