import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { git } from "./git-ops.ts";
import { reviewGate, reviewGateProblem } from "./review-gate.ts";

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
  const result = reviewGate("o/r", pull, opts, (bin, args, cwd) => {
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
      "github.com/o/r#5",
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
  const plan = { ...opts, "plan-ref": "local" };
  assert.throws(() => reviewGate("o/r", pr, { ...plan, ref: "item" }), /action: omit --ref/u);
  const log = join(dir, "receipt-path");
  writeFileSync(
    bin,
    `#!/usr/bin/env python3
import json, pathlib, subprocess, sys
args = sys.argv[2:]
opts = dict(zip(args[::2],args[1::2]))
assert opts["--ref"] == opts["--target"] == "github.com/o/r#5"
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
print("review receipt: same-family; run private; author role implementer; head ${headSha}")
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
  for (const flag of ["risk", "ref", "plan-ref"])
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
  assert.throws(
    () => reviewGate("o/r", { ...pr, headSha: code }, options, () => pass),
    /non-release/u,
  );
  assert.equal(git(dir, ["worktree", "list"]).split("\n").length, 1);
});
