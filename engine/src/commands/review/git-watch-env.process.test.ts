import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";

import { spawnTextExec } from "../../core/git-text.ts";
import { createReadJournal, watchPlainGit, type PlainGitOptions } from "./entry-e1.ts";

function fixture(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ao-git-watch-env-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "xdg"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const repo = join(home, "repo");
  const dot = join(repo, ".git");
  function git(cwd: string, ...args: string[]): string {
    const result = spawnSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { env, cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  git(home, "init", "-q", "-b", "main", repo);
  const commit = () => git(repo, "commit", "-q", "--allow-empty", "-m", "fixture");
  const worktree = () => {
    commit();
    const linked = join(home, "linked");
    git(repo, "worktree", "add", "-qb", "linked", linked);
    return { linked, gitDir: join(dot, "worktrees", "linked") };
  };
  function watch(
    opts?: PlainGitOptions,
    root = repo,
    vars: Record<string, string | undefined> = env,
  ) {
    const journal = createReadJournal();
    watchPlainGit(journal, root, vars, opts);
    return journal;
  }
  return { home, env, repo, dot, commit, git, worktree, watch };
}

const modes = ["identity", "refs"] as const;

void test("G19: benign harness GIT_* variables are admitted and dropped before git sees them", (t) => {
  const { env, repo, watch } = fixture(t);
  const harnessVars = {
    ...env,
    GIT_EDITOR: "true",
    GIT_PAGER: "cat",
    GIT_ASKPASS: "",
    GIT_SEQUENCE_EDITOR: ":",
    GIT_MERGE_AUTOEDIT: "no",
    GIT_SSH_COMMAND: "ssh",
    GIT_AUTHOR_NAME: "a",
    GIT_COMMITTER_EMAIL: "a@b",
    GIT_PS1_SHOWDIRTYSTATE: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CONFIG_NOSYSTEM: "true",
  };
  for (const mode of modes) {
    const seenEnvs: Readonly<Record<string, string>>[] = [];
    const journal = watch(
      {
        mode,
        exec(request) {
          seenEnvs.push(request.env);
          return spawnTextExec(request);
        },
      },
      repo,
      harnessVars,
    );
    assert.equal(journal.verify(), true);
    assert.equal(seenEnvs.length, 2);
    for (const gitProcessEnv of seenEnvs) {
      assert.equal("GIT_AUTHOR_NAME" in gitProcessEnv, false);
      assert.equal("GIT_COMMITTER_EMAIL" in gitProcessEnv, false);
      assert.equal("GIT_PS1_SHOWDIRTYSTATE" in gitProcessEnv, false);
      assert.equal("GIT_OPTIONAL_LOCKS" in gitProcessEnv, false);
      assert.equal("GIT_SSH_COMMAND" in gitProcessEnv, false);
      assert.equal(gitProcessEnv.GIT_EDITOR, ":");
      assert.equal(gitProcessEnv.GIT_PAGER, "cat");
    }
  }
});

void test("G20b: linked worktree through a symlinked parent directory is admitted and detects retargeting", (t) => {
  const { home, worktree, watch } = fixture(t);
  const { linked, gitDir } = worktree();
  const linkParent = join(home, "link-parent");
  const otherParent = join(home, "other-parent");
  mkdirSync(otherParent);
  symlinkSync(home, linkParent);
  const relGitDir = gitDir.slice(home.length + 1);
  writeFileSync(join(linked, ".git"), `gitdir: ${join(linkParent, relGitDir)}\n`);

  const journal = watch({}, linked);
  assert.equal(journal.verify(), true);

  const retargeted = watch({}, linked);
  rmSync(linkParent);
  symlinkSync(otherParent, linkParent);
  assert.equal(retargeted.verify(), false);
});

void test("G21: macOS system gitconfig paths are sealed when GIT_CONFIG_NOSYSTEM is not enabled", (t) => {
  const { env, repo } = fixture(t);
  const macPaths = [
    "/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig",
    "/Applications/Xcode.app/Contents/Developer/usr/share/git-core/gitconfig",
    "/opt/homebrew/etc/gitconfig",
    "/usr/local/etc/gitconfig",
  ];
  const probed: string[] = [];
  const journal = createReadJournal();
  const origReadFile = journal.readFile.bind(journal);
  journal.readFile = (abs: string) => {
    probed.push(abs);
    return origReadFile(abs);
  };
  watchPlainGit(
    journal,
    repo,
    { ...env, GIT_CONFIG_NOSYSTEM: "false" },
    {
      mode: "identity",
      platform: "darwin",
    },
  );
  for (const path of macPaths) {
    assert.equal(probed.includes(path), true, `expected ${path} to be sealed on darwin`);
  }
  assert.equal(journal.verify(), true);

  const probedNosys: string[] = [];
  const jNosys = createReadJournal();
  const origReadFile2 = jNosys.readFile.bind(jNosys);
  jNosys.readFile = (abs: string) => {
    probedNosys.push(abs);
    return origReadFile2(abs);
  };
  watchPlainGit(
    jNosys,
    repo,
    { ...env, GIT_CONFIG_NOSYSTEM: "TRUE" },
    {
      mode: "identity",
      platform: "darwin",
    },
  );
  for (const path of macPaths) {
    assert.equal(probedNosys.includes(path), false, `expected ${path} skipped when NOSYSTEM=TRUE`);
  }
  assert.equal(jNosys.verify(), true);
});

void test("G23: packed slash-named branch and remote symref without loose dir are admitted", (t) => {
  const { dot, repo, commit, git, watch } = fixture(t);
  commit();
  git(repo, "checkout", "-qb", "feat/sub/x");
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/feat/sub/x");
  git(repo, "pack-refs", "--all");

  const jStable = watch();
  git(repo, "branch", "unrelated");
  assert.equal(jStable.verify(), true);

  const jCommit = watch();
  commit();
  assert.equal(jCommit.verify(), false);
  git(repo, "pack-refs", "--all");

  const jPacked = watch();
  appendFileSync(join(dot, "packed-refs"), "# touch\n");
  assert.equal(jPacked.verify(), false);

  const jLink = watch();
  symlinkSync(join(dot, "refs/heads"), join(dot, "refs/heads/feat"));
  assert.equal(jLink.verify(), false);
});

void test("disabled global Git config requires explicit ref watching", (t) => {
  const { env, repo, watch } = fixture(t);
  const disabled = { ...env, GIT_CONFIG_GLOBAL: "/dev/null" };
  for (const options of [undefined, { mode: "identity" } as const])
    assert.throws(() => watch(options, repo, disabled), {
      message: "unsupported or changed Git checkout",
    });
  const seen: (string | undefined)[] = [];
  const journal = watch(
    {
      mode: "refs",
      exec(request) {
        seen.push(request.env.GIT_CONFIG_GLOBAL);
        return spawnTextExec(request);
      },
    },
    repo,
    disabled,
  );
  assert.deepEqual(seen, ["/dev/null", "/dev/null"]);
  assert.equal(journal.verify(), true);
  disabled.GIT_CONFIG_GLOBAL = join(env.HOME, "other");
  assert.equal(journal.verify(), false);
  assert.throws(() => watch({ mode: "refs" }, repo, disabled), {
    message: "unsupported or changed Git checkout",
  });
});

void test("#2128: a concurrent commit in a linked worktree invalidates the watched branch", (t) => {
  const { env, git, worktree, watch } = fixture(t);
  const { linked } = worktree();
  const journal = watch({ mode: "refs" }, linked, { ...env, GIT_CONFIG_GLOBAL: "/dev/null" });
  git(linked, "commit", "-q", "--allow-empty", "-m", "advance linked branch");
  assert.equal(journal.verify(), false);
});

for (const path of ["shallow", "info/grafts"]) {
  void test("full history rejects " + path + " before Git runs", (t) => {
    const { dot, watch } = fixture(t);
    const journal = watch({ mode: "refs", requireFullHistory: true });
    assert.equal(journal.verify(), true);
    writeFileSync(join(dot, path), "");
    assert.equal(journal.verify(), false);
    let calls = 0;
    assert.throws(
      () =>
        watch({
          mode: "refs",
          requireFullHistory: true,
          exec(request) {
            calls++;
            return spawnTextExec(request);
          },
        }),
      { message: "unsupported or changed Git checkout" },
    );
    assert.equal(calls, 0);
  });
}

for (const [key, value] of [
  ["extensions.partialclone", "origin"],
  ["remote.origin.promisor", "true"],
  ["remote.up.stream.partialclonefilter", "blob:none"],
] as const) {
  void test("full history rejects " + key, (t) => {
    const { repo, git, watch } = fixture(t);
    git(repo, "config", key, value);
    assert.equal(watch({ mode: "refs" }).verify(), true);
    assert.throws(() => watch({ mode: "refs", requireFullHistory: true }), {
      message: "unsupported or changed Git checkout",
    });
  });
}
