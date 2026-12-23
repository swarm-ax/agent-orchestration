import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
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
  GIT_CONFIG_NOSYSTEM: "1",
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
writeFileSync(
  join(home, ".gitconfig"),
  "[user]\nname = fixture\nemail = fixture@example.invalid\n",
);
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

function engine(argv: string[], cwd: string, extra: Record<string, string> = {}) {
  const route = {
    assets: { preferences: { runtime: { engine: "ts" } } },
    env: { ...env, ...extra },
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

/** A fresh repository with one commit (also `origin/main`) and, unless bare, one aged worktree. */
function small(name: string, ...add: string[]): { main: string; dir: string } {
  const main = join(base, name, "main");
  const dir = join(base, name, "linked");
  mkdirSync(main, { recursive: true });
  git(main, "init", "-q", "-b", "main", "--template=");
  if (name !== "no-index") writeFileSync(join(main, ".gitignore"), "loop\n");
  git(main, "add", "-A");
  git(main, "commit", "--allow-empty", "-qm", "base");
  git(main, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(main, "worktree", "add", "-q", "--detach", ...add, dir);
  age(join(base, name));
  return { main, dir };
}

/** The engine defers, having run nothing that shows and written nothing. */
function quiet(main: string, reason: string, extra: Record<string, string> = {}): void {
  assets("version: 1\n");
  forget();
  const result = engine([], main, extra);
  assert.ok(result.status === "defer" && result.reason.includes(reason), JSON.stringify(result));
  assert.deepEqual(summaries(), []);
}

/** An fsmonitor hook or clean filter that records that it ran. */
function spy(name: string): { script: string; log: string } {
  const [script, log] = [join(base, `${name}.sh`), join(base, `${name}.log`)];
  writeFileSync(script, `#!/bin/sh\necho ran >>'${log}'\ncat\n`, { mode: 0o755 });
  return { script, log };
}

for (const key of ["core.fsmonitor", "filter.spy.clean"])
  void test(`worktrees defers before git can run ${key}`, () => {
    const { main } = small(key);
    const { script, log } = spy(key);
    writeFileSync(join(main, ".git/info-attributes"), "");
    git(main, "config", "core.attributesFile", join(main, ".git/info-attributes"));
    writeFileSync(join(main, ".git/info-attributes"), "* filter=spy\n");
    git(main, "config", key, script);
    quiet(main, "can run");
    assert.equal(existsSync(log), false, "a deferred call ran the hook");
  });

void test("worktrees defers under a GIT_* variable before any git call", () => {
  const { main } = small("trace");
  const log = join(base, "trace.log");
  quiet(main, "GIT_TRACE", { GIT_TRACE: log });
  assert.equal(existsSync(log), false, "a deferred call ran git");
});

void test("worktrees defers on a symlink loop, which os.walk reads as a file", () => {
  const { main, dir } = small("loop");
  symlinkSync("loop", join(dir, "loop"));
  age(dir);
  assets("version: 1\n");
  assert.match(python([], main).stdout, pythonRegex("retire linked\n"));
  quiet(main, "stat");
});

void test("worktrees defers on a checkout with no index", () => {
  const { main, dir } = small("no-index", "--no-checkout");
  assert.equal(existsSync(join(git(dir, "rev-parse", "--absolute-git-dir"), "index")), false);
  assets("version: 1\n");
  assert.match(python([], main).stdout, pythonRegex("keep linked unreadable\n"));
  quiet(main, "stat");
});

void test("the summary is mode 0600 under any umask, as Python writes it", () => {
  const { main } = small("umask");
  assets("version: 1\n");
  const modes = (): number[] =>
    summaries().map(([name]) => statSync(join(state, name)).mode & 0o777);
  const before = process.umask(0o277);
  try {
    forget();
    python([], main);
    assert.deepEqual(modes(), [0o600]);
    forget();
    assert.equal(engine([], main).status, "handled");
    assert.deepEqual(modes(), [0o600]);
  } finally {
    process.umask(before);
  }
});
