import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { initHermeticGit } from "../../../tooling/git-hermetic.fixture.ts";
import { tree } from "../../slice-router/host-shape/tree.ts";

const scripts = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const cli = resolve(import.meta.dirname, "../../cli.ts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-flags-"));
after(() => rmSync(box, { recursive: true, force: true }));
const cwd = join(box, "widget");
const home = join(box, "home");
mkdirSync(cwd);
mkdirSync(home);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  AO_HOST_ID: "fixture",
  AO_NO_DAEMON: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
initHermeticGit(cwd, { args: ["-b", "main"], env });
git("commit", "-q", "--allow-empty", "-m", "base");
writeFileSync(join(cwd, "tracked.txt"), "committed\n");
git("add", "tracked.txt");
git("commit", "-qm", "head");
writeFileSync(join(cwd, "tracked.txt"), "dirty\n");
writeFileSync(join(cwd, "untracked.jsonl"), "{invalid\n");
const head = git("rev-parse", "HEAD");
const missing = join(box, "absent", "ledger.jsonl");

const oracle = String.raw`
import sys
sys.path.insert(0, sys.argv[1])
import orch_core as core
import orch_cli
args = orch_cli.build_parser(core, lazy=True, prog="orch.py").parse_args(sys.argv[2:])
sys.exit(core.scope_cmd(args))
`;

for (const { label, base, flags, code } of [
  { label: "missing ledger directory", base: "HEAD~1", flags: ["--ledger", missing], code: 0 },
  {
    label: "existing malformed untracked ledger",
    base: "HEAD~1",
    flags: ["--ledger=untracked.jsonl", "--full", "--max-files", "1"],
    code: 0,
  },
  {
    label: "committed range with a directory as ledger",
    base: "HEAD~1",
    flags: ["--ledger", home, "--head", head, "--full"],
    code: 0,
  },
  { label: "missing base", base: "missing-base", flags: ["--ledger", missing], code: 1 },
]) {
  void test(`scope --ledger alone matches Python with ${label}`, () => {
    const args = ["scope", "--base", base, ...flags];
    const before = tree(box);
    const python = spawnSync("python3", ["-c", oracle, scripts, ...args], {
      cwd,
      env: { ...env, AO_ENGINE: "python", PYTHONDONTWRITEBYTECODE: "1" },
    });
    assert.ifError(python.error);
    assert.equal(python.status, code, python.stderr.toString());
    assert.deepEqual(tree(box), before, "Python scope must leave the fixture untouched");
    const node = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
    });
    assert.ifError(node.error);
    assert.equal(node.status, python.status, node.stderr.toString());
    assert.deepEqual(node.stdout, python.stdout);
    assert.deepEqual(node.stderr, python.stderr);
    assert.deepEqual(tree(box), before, "TypeScript scope must leave the fixture untouched");
  });
}
