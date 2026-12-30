import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { git } from "./git-ops.ts";
import { reviewGate } from "./review-gate.ts";

const pull = { number: 5, baseSha: "b".repeat(40), headSha: "a".repeat(40) };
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
      "--repo-name",
      "r",
    ]);
    return "action: land now";
  });
  assert.equal(result.description, "v1 pr=#5 mode=review risk=m rounds=0 xfam=0 base=bbbbbbbbbbbb");
  reviewGate("o/r", pull, { ...opts, "plan-ref": "local", ref: "item" }, (_, args) => {
    assert.equal(args[args.indexOf("--ref") + 1], "item");
    assert.deepEqual(args.slice(-6), [
      "--plan-ref",
      "local",
      "--adapter",
      "github",
      "--target",
      "github.com/o/r#5",
    ]);
    return "";
  });
  const bin = join(dir, "installed");
  writeFileSync(
    bin,
    "#!/bin/sh\necho 'action: hold landing'\necho 'missing evidence' >&2\nexit 3\n",
    { mode: 0o755 },
  );
  process.env["AO_ORCH_BIN"] = bin;
  assert.throws(() => reviewGate("o/r", pull, opts), /action: hold landing\s+missing evidence/u);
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
  const pr = { number: 5, baseSha, headSha };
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
