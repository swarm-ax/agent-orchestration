import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { git } from "./git-ops.ts";
import { counters } from "./review-counters.ts";
import { reviewGate, reviewGateProblem, spawnLimits } from "./review-gate.ts";

const pull = { number: 5, baseRef: "main", baseSha: "b".repeat(40), headSha: "a".repeat(40) };
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-test-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test("installed orch receives canonical defaults and plan identity", (t) => {
  const dir = temp(t);
  const original = process.env["AO_ORCH_BIN"];
  t.after(() => {
    if (original === undefined) delete process.env["AO_ORCH_BIN"];
    else process.env["AO_ORCH_BIN"] = original;
  });
  delete process.env["AO_ORCH_BIN"];
  const opts = { "repo-dir": dir };
  const result = reviewGate("O/R", pull, opts, (bin, args, cwd) => {
    if (bin === "git") return pull.baseSha;
    assert.equal(bin, join(homedir(), ".agents/skills/agent-orchestration/scripts/orch"));
    assert.equal(cwd, dir);
    assert.deepEqual(args, [
      "land-check",
      "--base",
      pull.baseSha,
      "--head",
      pull.headSha,
      "--risk",
      "medium",
      "--ref",
      "https://github.com/O/R/pull/5",
      "--repo-name",
      "R",
      "--repo",
      dir,
    ]);
    return "action: land now";
  });
  assert.equal(result.description, "v1 pr=#5 mode=review risk=m rounds=0 xfam=0 base=bbbbbbbbbbbb");
  git(dir, ["init", "-q"]);
  const commit = () => {
    git(dir, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    ]);
    return git(dir, ["rev-parse", "HEAD"]);
  };
  const common = commit();
  const headSha = commit();
  git(dir, ["checkout", "--detach", common]);
  writeFileSync(join(dir, "main"), "advanced");
  git(dir, ["add", "main"]);
  const baseSha = commit();
  const pr = { ...pull, headSha, baseSha };
  assert.throws(() => reviewGate("o/r", pull, opts), /action: git fetch origin/u);
  process.env["AO_ORCH_BIN"] = join(dir, "missing");
  assert.throws(() => reviewGate("o/r", pr, opts), /action: install .*AO_ORCH_BIN/u);
  const bin = join(dir, "installed");
  writeFileSync(
    bin,
    "#!/bin/sh\necho 'action: hold landing'\necho 'missing evidence' >&2\nexit 3\n",
    { mode: 0o755 },
  );
  process.env["AO_ORCH_BIN"] = bin;
  assert.throws(() => reviewGate("o/r", pr, opts), /action: hold landing\s+missing evidence/u);
  const plan = { ...opts, "plan-ref": "local", "repo-name": "canonical" };
  assert.throws(() => reviewGate("o/r", pr, { ...plan, ref: "item" }), /action: omit --ref/u);
  const log = join(dir, "receipt-path");
  writeFileSync(
    bin,
    `#!/usr/bin/env python3
import json, pathlib, subprocess, sys
args = sys.argv[2:]
opts = dict(zip(args[::2],args[1::2]))
assert opts["--ref"] == "https://github.com/o/r/pull/5"
assert opts["--target"] == "github.com/o/r#5"
assert opts["--repo-name"] == "canonical"
assert opts["--base"] == "${common}" and opts["--head"] == "${headSha}"
assert opts["--plan-ref"] == "local" and "--forge-state" not in opts
adapter = pathlib.Path(opts["--adapter"])
assert not adapter.is_relative_to(pathlib.Path.cwd())
def call(op):
    request = json.dumps({"operation":op,"target":opts["--target"]})
    return subprocess.run([adapter],input=request,text=True,capture_output=True)
assert call("merge").returncode != 0
assert json.loads(call("read").stdout) == dict(repo="github.com/o/r",target=opts["--target"],head="${headSha}",base="${baseSha}",base_ref="main",merge_queue=True)
pathlib.Path(opts["--write-receipt"]).write_text("private")
pathlib.Path("receipt-path").write_text(opts["--write-receipt"])
print("review receipt: same-family; run private; author role implementer; head ${headSha}", file=sys.stderr)
`,
  );
  const approved = reviewGate("o/r", pr, plan);
  assert.equal(
    approved.description,
    `v1 pr=#5 mode=review risk=m rounds=1 xfam=0 base=${common.slice(0, 12)}`,
  );
  assert.equal(existsSync(readFileSync(log, "utf8")), false);
});

void test("release checks the exact detached head and rejects ordinary PRs, failures and code", (t) => {
  const dir = temp(t);
  git(dir, ["init", "-q"]);
  const commit = () => {
    git(dir, ["add", "-A"]);
    git(dir, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-qm",
      "fixture",
    ]);
    return git(dir, ["rev-parse", "HEAD"]);
  };
  mkdirSync(join(dir, "changes"));
  writeFileSync(join(dir, "changes/note.md"), "old");
  const baseSha = commit();
  writeFileSync(join(dir, "changes/note.md"), "new");
  const headSha = commit();
  writeFileSync(join(dir, "code.ts"), "code");
  const code = commit();
  const options = { "repo-dir": dir, "mechanical-release": true };
  const pr = { number: 5, baseRef: "main", baseSha, headSha };
  for (const flag of ["risk", "ref", "plan-ref", "repo-name"])
    assert.throws(() => reviewGate("o/r", pr, { ...options, [flag]: "low" }), /action: remove/u);
  const pass = "ok: mechanical release matches the pending fragments\n";
  const status = reviewGate("o/r", pr, options, (bin, args) => {
    assert.equal(bin, "python3");
    assert.deepEqual(args.slice(0, 4), ["-I", "tools/repo.py", "check-pr", "--root"]);
    assert.equal(git(args[4] ?? "", ["rev-parse", "HEAD"]), headSha);
    assert.equal(args[6], baseSha);
    return pass;
  });
  assert.equal(
    status.description,
    `v1 pr=#5 mode=release risk=l rounds=0 xfam=0 base=${baseSha.slice(0, 12)}`,
  );
  assert.equal(reviewGateProblem(dir, pr, [status]), undefined);
  assert.match(
    reviewGateProblem(dir, { ...pr, headSha: code }, [status]) ?? "",
    /release files only/u,
  );
  assert.throws(() => reviewGate("o/r", pr, options, () => "ok: ordinary PR"), /regenerate/u);
  assert.throws(
    () =>
      reviewGate("o/r", pr, options, () => {
        throw new Error("check failed");
      }),
    /check failed/u,
  );
  mkdirSync(join(dir, "tools"));
  writeFileSync(
    join(dir, "tools/repo.py"),
    'import sys\nprint("error: ruff-install: Ruff is missing")\nprint("action: install Ruff", file=sys.stderr)\nsys.exit(1)\n',
  );
  assert.throws(
    () => reviewGate("o/r", pr, options),
    /error: ruff-install: Ruff is missing\s+action: install Ruff/u,
  );
  assert.throws(
    () => reviewGate("o/r", { ...pr, headSha: code }, options, () => pass),
    /non-release/u,
  );
  assert.equal(git(dir, ["worktree", "list"]).split("\n").length, 1);
});

void test("successful land-check output supplies conservative review counters", (t) => {
  const dir = temp(t);
  const target = "github.com/o/r#5";
  const assets = process.env["AGENT_ORCHESTRATION_ASSETS"];
  process.env["AGENT_ORCHESTRATION_ASSETS"] = join(dir, "assets.yaml");
  t.after(() => {
    if (assets === undefined) delete process.env["AGENT_ORCHESTRATION_ASSETS"];
    else process.env["AGENT_ORCHESTRATION_ASSETS"] = assets;
  });
  const range = `${pull.baseSha}..${pull.headSha}`;
  const row = {
    event: "review-round",
    run_id: "private-review-run",
    role: "reviewer",
    result: "clean",
    dirty: false,
    relation: "cross-family",
    base: pull.baseSha,
    head: pull.headSha,
    ref_identity: { authority: "github.com", repo_path: "o/r", kind: "pr", item_id: "5" },
  };
  const ledger = join(dir, "ledger.jsonl");
  const cases = [
    ["action: land now", 0, 0],
    ["review receipt: authorized exception private; head private", 0, 0],
    ["review receipt: cross-family A -> B; run private", 1, 1],
    ["review receipt: same-family (same-model, fresh context); run private", 1, 0],
    ["review relation: cross-family; run private", 1, 1],
    [`review evidence: stale ${range}`, 0, 0],
    [`review evidence: equivalent patch ${range}`, 1, 1],
    [
      `review evidence: equivalent patch ${range}\nreview receipt: authorized exception private`,
      0,
      0,
    ],
    [`review evidence: automatic merge ${range}`, 1, 1],
    [`review evidence: text-only delta ${range} -> ${range}`, 1, 1],
  ] as const;
  writeFileSync(ledger, JSON.stringify(row) + "\n");
  for (const [line, rounds, xfam] of cases)
    assert.deepEqual(counters(`${line}\naction: land now`, dir, target), { rounds, xfam });
  const equivalent = `review evidence: equivalent patch ${range}`;
  for (const sample of [
    { ...row, relation: "same-family" },
    { ...row, dirty: true },
    { ...row, ref_identity: { ...row.ref_identity, item_id: "6" } },
    { ...row, base: pull.headSha },
    { ...row, delta_from: pull.headSha },
    { ...row, scope: "text-only" },
    { ...row, unexecuted: false },
    { ...row, run_id: undefined },
    { ...row, run_id: "" },
    { ...row, run_id: " " },
    { ...row, run_id: 5 },
  ]) {
    writeFileSync(ledger, JSON.stringify(sample) + "\n");
    assert.deepEqual(counters(equivalent, dir, target), { rounds: 1, xfam: 0 });
  }
});

void test("only land-check waits for the review ledger, and a timeout says how to retry", (t) => {
  assert.deepEqual(spawnLimits(["merge-base"], {}), { timeout: 120_000, env: {} });
  assert.deepEqual(spawnLimits(["land-check"], {}), {
    timeout: 900_000,
    env: { AO_REVIEWS_LOCK_TIMEOUT_MS: "780000" },
  });
  assert.equal(
    spawnLimits(["land-check"], { AO_REVIEWS_LOCK_TIMEOUT_MS: "7" }).env[
      "AO_REVIEWS_LOCK_TIMEOUT_MS"
    ],
    "7",
  );
  const dir = temp(t);
  assert.throws(
    () =>
      reviewGate("O/R", pull, { "repo-dir": dir, ref: "o/r#5" }, (bin) => {
        if (bin === "git") return pull.baseSha;
        throw Object.assign(new Error("spawnSync orch ETIMEDOUT"), { code: "ETIMEDOUT" });
      }),
    {
      message: `land-check did not finish in time: the review ledger is busy; action: retry node engine/tooling/land-queue/cli.ts enqueue 5 --head ${pull.headSha} --ref 'o/r#5' --repo-dir ${dir}`,
    },
  );
});
