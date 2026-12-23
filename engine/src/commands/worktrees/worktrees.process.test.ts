import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { dispatchSliceC } from "../../slice-router/entry.ts";

// `orch.py worktrees` through the engine, beside the real Python command on the same checkouts:
// stdout, stderr, exit code and the eligibility summary it writes must be the same.
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const base = mkdtempSync(join(tmpdir(), "worktrees-port-"));
after(() => rmSync(base, { recursive: true, force: true }));

const home = join(base, "home");
const state = join(home, ".config/agent-orchestration");
const repo = join(base, "repo");
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  LANG: "C.UTF-8",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

/** Every file below `dir` (and its git directory) looks three days old. */
function age(dir: string): void {
  const then = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) age(path);
    lutimesSync(path, then, then);
  }
}

mkdirSync(state, { recursive: true });
mkdirSync(repo);
git(repo, "init", "-q", "-b", "main", "--template=");
writeFileSync(join(repo, "a.txt"), "a\n");
git(repo, "add", "-A");
git(repo, "commit", "-qm", "base");
git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");

/** A linked worktree of `repo`; `ahead` adds a commit no remote holds. */
function linked(path: string, branch: string | undefined, ahead = false): string {
  const dir = join(base, path);
  const flags = branch === undefined ? ["--detach"] : ["-b", branch];
  git(repo, "worktree", "add", "-q", ...flags, dir);
  if (ahead) git(dir, "commit", "-q", "--allow-empty", "-m", "local");
  return dir;
}

linked("w/merged", undefined);
linked("w/unpushed-detached", undefined, true);
linked("w/unpushed-branch", "local", true);
linked("w/known", "known");
linked("x/merged", undefined);
linked("w/odd (name)!*'", undefined);
writeFileSync(join(linked("w/dirty", undefined), "new.txt"), "x\n");
const skipped = linked("w/skip", undefined);
git(skipped, "update-index", "--skip-worktree", "a.txt");
const bisect = linked("w/bisect", undefined);
writeFileSync(join(git(bisect, "rev-parse", "--absolute-git-dir"), "BISECT_LOG"), "x\n");
const inner = linked("w/inner-repo", undefined);
mkdirSync(join(inner, "ignored"));
git(join(inner, "ignored"), "init", "-q", "--template=");
writeFileSync(join(repo, ".git/info-exclude"), "");
git(repo, "config", "core.excludesFile", join(repo, ".git/info-exclude"));
writeFileSync(join(repo, ".git/info-exclude"), "ignored/\n");
const holder = linked("w/holder", undefined);
linked("w/holder/ignored", undefined);
git(repo, "worktree", "lock", linked("w/locked", undefined));
rmSync(linked("w/gone", undefined), { recursive: true });
const unreadable = linked("w/no-gitfile", undefined);
chmodSync(join(unreadable, ".git"), 0o000);
assert.ok(holder);
age(base);
linked("w/fresh", undefined);

const summaries = (): [string, string][] =>
  readdirSync(state)
    .filter((name) => name.startsWith(".worktrees-"))
    .map((name) => [
      name,
      readFileSync(join(state, name), "utf8").replace(
        pythonRegex(String.raw`"at":[0-9.]+`),
        '"at":0',
      ),
    ]);
const forget = (): void => {
  for (const [name] of summaries()) rmSync(join(state, name));
};

function engine(argv: string[], cwd: string) {
  const route = {
    assets: { preferences: { runtime: { engine: "ts" } } },
    env,
    nativeAvailable: true,
    nodeAvailable: true,
  };
  return dispatchSliceC("worktrees", argv, { cwd, route });
}

function python(argv: string[], cwd: string) {
  const done = spawnSync("python3", [orch, "worktrees", ...argv], {
    cwd,
    env: { ...env, PYTHONDONTWRITEBYTECODE: "1" },
    encoding: "utf8",
  });
  return { exitCode: done.status, stdout: done.stdout, stderr: done.stderr };
}

const assets = (text: string): void => writeFileSync(join(state, "assets.yaml"), text);

for (const [name, cwd] of [
  ["from the main checkout", repo],
  ["from inside a linked worktree", join(base, "w/merged")],
] as const)
  void test(`worktrees matches orch.py ${name}`, () => {
    assets("version: 1\npreferences:\n  report_acks: false\n");
    forget();
    const expected = python([], cwd);
    const written = summaries();
    forget();
    const actual = engine([], cwd);
    assert.deepEqual(actual, { status: "handled", ...expected });
    assert.deepEqual(summaries(), written);
    for (const reason of ["protected", "dirty", "unpushed", "unknown-pr", "nested", "recent"])
      assert.match(expected.stdout, pythonRegex(` ${reason}\n`));
  });

void test("worktrees defers what it does not model, and writes nothing", () => {
  const deferred = (argv: string[], reason: string): void => {
    forget();
    const result = engine(argv, repo);
    assert.ok(result.status === "defer" && result.reason.includes(reason), reason);
    assert.deepEqual(summaries(), []);
  };
  assets("version: 1\n");
  deferred(["--retire"], "flag not ported");
  deferred(["--branch", "known"], "flag not ported");
  assets("preferences:\n  worktrees:\n    retire: off\n");
  deferred([], "preferences.worktrees");
  assets("harnesses:\n  t3: {}\n");
  deferred([], "not modelled");
  assets("version: 1\n");
  mkdirSync(join(repo, ".agents"));
  writeFileSync(join(repo, ".agents/orchestration.md"), "- Worktrees: {retire: off}\n");
  deferred([], "Worktrees");
  rmSync(join(repo, ".agents"), { recursive: true });
});
