// Witness for `checkoutGit` (#617, B5b and X2): the checkout context reads the caller's Git config as
// Python's `core._git` does (a global `url.*.insteadOf`, a global or system `safe.directory`), while replace objects,
// fsmonitor, hooks, transports, optional locks and the deadline stay pinned. The strict review-pack context is the knob matrix's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkoutGit } from "./hermetic-git.ts";

type Env = Record<string, string | undefined>;
const checkout = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const root = mkdtempSync(join(resolve(tmpdir()), "ao-checkout-git-"));
after(() => rmSync(root, { recursive: true, force: true }));
const [home, safeHome, repo] = [join(root, "home"), join(root, "safe"), join(root, "repo")];
const host: Env = { PATH: process.env.PATH, HOME: home };
// The host's system config stays out: GitHub's Ubuntu images ship `[safe] directory = *` in /etc/gitconfig.
const env: Env = { ...host, GIT_CONFIG_NOSYSTEM: "1" };
const INSTEAD_OF = '[url "https://forge.example/"]\n\tinsteadOf = ex:\n';

function run(args: readonly string[], runEnv: Env = env): string {
  const options = [
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.com",
    "-c",
    "commit.gpgSign=false",
  ];
  const result = spawnSync("git", [...options, ...args], {
    cwd: repo,
    env: runEnv,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
for (const dir of [home, safeHome, repo]) mkdirSync(dir);
writeFileSync(join(home, ".gitconfig"), INSTEAD_OF);
writeFileSync(join(safeHome, ".gitconfig"), `${INSTEAD_OF}[safe]\n\tdirectory = *\n`);
writeFileSync(join(root, "system.gitconfig"), "[safe]\n\tdirectory = *\n");
run(["init", "-q"]);
writeFileSync(join(repo, "a.txt"), "a\n");
run(["add", "a.txt"]);
run(["commit", "-q", "-m", "base"]);
run(["remote", "add", "origin", "ex:o/r"]);

/** Python's `core._git(cwd, *args)` for each call: `[rc, text]`. */
function python(calls: readonly (readonly string[])[], pythonEnv: Env): [number, string][] {
  const script = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
print(json.dumps([list(core._git(sys.argv[1], *args)) for args in json.load(sys.stdin)]))
`;
  const result = spawnSync("python3", ["-c", script, repo], {
    cwd: checkout,
    encoding: "utf8",
    env: { ...pythonEnv, AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(calls),
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as [number, string][];
}
const ours = (args: readonly string[], ourEnv: Env = env) => {
  const result = checkoutGit({ cwd: repo, env: ourEnv })(args);
  return [result.code, result.text];
};

void test("checkoutGit applies the caller's url.*.insteadOf to remote get-url, as Python does", () => {
  const args = ["remote", "get-url", "--", "origin"];
  assert.deepEqual(ours(args), [0, "https://forge.example/o/r\n"]);
  assert.deepEqual(python([args], env), [[0, "https://forge.example/o/r\n"]]);
});

void test("a global or system safe.directory admits a checkout another user owns, as in Python", () => {
  const args = ["rev-parse", "--is-inside-work-tree"];
  const owner = { ...env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
  const [code, text] = ours(args, owner);
  const [[rc, out] = [0, ""]] = python([args], owner);
  assert.deepEqual([code, rc], [128, 128]);
  assert.ok(String(text).includes("dubious ownership") && out.includes("dubious ownership"));
  const system = join(root, "system.gitconfig");
  for (const admitted of [
    { ...owner, HOME: safeHome },
    { ...host, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_SYSTEM: system },
  ]) {
    assert.deepEqual(ours(args, admitted), [0, "true\n"]);
    assert.deepEqual(python([args], admitted), [[0, "true\n"]]);
  }
});

void test("replace objects, fsmonitor and an expired deadline never reach a checkout read", () => {
  const other = run(["commit-tree", "HEAD^{tree}", "-m", "other"]);
  run(["replace", run(["rev-parse", "HEAD"]), other]);
  const subject = ["log", "-1", "--format=%s", "HEAD"];
  assert.deepEqual(ours(subject), [0, "base\n"]);
  assert.deepEqual(python([["--no-replace-objects", ...subject], subject], env), [
    [0, "base\n"],
    [0, "other\n"],
  ]);
  const marker = join(root, "fsmonitor-ran");
  const hook = join(root, "fsmonitor.sh");
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(hook, 0o755);
  run(["config", "core.fsmonitor", hook]);
  run(["status", "--porcelain"]);
  assert.ok(existsSync(marker), "the fixture's fsmonitor runs for a plain git status");
  rmSync(marker);
  assert.equal(ours(["status", "--porcelain"])[0], 0);
  assert.ok(!existsSync(marker), "checkoutGit pins core.fsmonitor=false");
  const expired = checkoutGit({ cwd: repo, env }, () => 0)(["status"]);
  assert.deepEqual([expired.code, expired.text], [124, "git timed out"]);
});

void test("a checkout read refreshes no index and runs no hook or transport", () => {
  const index = () => readFileSync(join(repo, ".git", "index"));
  const before = index();
  utimesSync(join(repo, "a.txt"), 1_000_000, 1_000_000);
  assert.deepEqual(ours(["status", "--porcelain"]), [0, ""]);
  assert.deepEqual(index(), before, "GIT_OPTIONAL_LOCKS=0: status leaves the index alone");
  run(["status", "--porcelain"]);
  assert.notDeepEqual(index(), before, "the fixture's plain git status refreshes the index");
  const marker = join(root, "hook-ran");
  const hook = join(repo, ".git", "hooks", "reference-transaction");
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(hook, 0o755);
  assert.equal(ours(["update-ref", "refs/heads/witness", "HEAD"])[0], 0);
  assert.ok(!existsSync(marker), "checkoutGit pins core.hooksPath=/dev/null");
  run(["update-ref", "refs/heads/plain", "HEAD"]);
  assert.ok(existsSync(marker), "the fixture's hook runs for a plain update-ref");
  assert.ok(run(["ls-remote", repo]).includes("refs/heads/plain"));
  const [code, text] = ours(["ls-remote", repo]);
  assert.ok(code !== 0 && String(text).includes("not allowed"), "GIT_ALLOW_PROTOCOL is empty");
});
