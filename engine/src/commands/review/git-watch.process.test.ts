import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";

import { spawnTextExec } from "../../core/git-text.ts";
import { deferralReason } from "../shared/result.ts";
import * as journalApi from "./entry-e1.ts";
import type { PlainGitOptions } from "./entry-e1.ts";

const { createReadJournal, watchPlainGit } = journalApi;

function fixture(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ao-git-watch-")));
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

function defers(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => deferralReason(error) !== undefined);
}

const modes = ["identity", "refs"] as const;

void test("G1: a directory checkout cannot declare a commondir", (t) => {
  const { dot, watch } = fixture(t);
  const journal = watch();
  writeFileSync(join(dot, "commondir"), ".\n");
  assert.equal(journal.verify(), false);
  defers(() => watch());
});

void test("G2: the sandwich catches config and HEAD mutations during the oracle", async (t) => {
  for (const [file, command] of [
    ["config", "rev-parse"],
    ["HEAD", "config"],
  ] as const) {
    await t.test(file, (sub) => {
      const { dot, watch } = fixture(sub);
      defers(() =>
        watch({
          exec(request) {
            const result = spawnTextExec(request);
            if (request.args[0] === command) {
              const path = join(dot, file);
              const original = readFileSync(path);
              appendFileSync(path, "\n");
              writeFileSync(path, original);
            }
            return result;
          },
        }),
      );
    });
  }
});

void test("G3: Git-reported includes defer even when the include does not contribute", (t) => {
  const { dot, watch } = fixture(t);
  const path = join(dot, "config");
  const original = readFileSync(path, "utf8");
  for (const include of [
    "[include] path = ../extra.cfg",
    "[include] path = no-existe.cfg",
    '[includeIf "gitdir:/nope/"] path = x.cfg',
    '[includeIf "onbranch:nope"] path = x.cfg',
  ]) {
    writeFileSync(path, original + include + "\n");
    defers(() => watch());
  }
});

void test("G3: ignored configs are sealed and activating them invalidates the journal", (t) => {
  const { dot, env, home, repo, git, watch } = fixture(t);
  const fallback = join(home, ".config", "git");
  mkdirSync(fallback, { recursive: true });
  const config = join(fallback, "config");
  const include = "[include] path = no-existe.cfg\n";
  writeFileSync(config, include);
  assert.equal(watch().verify(), true);
  const changed = watch();
  appendFileSync(config, "# changed while ignored\n");
  assert.equal(changed.verify(), false);
  for (const xdg of [undefined, join(home, ".config")]) {
    const mutable: Record<string, string | undefined> = { ...env };
    const journal = watch({}, repo, mutable);
    mutable.XDG_CONFIG_HOME = xdg;
    assert.equal(journal.verify(), false);
    defers(() => watch({}, repo, mutable));
  }
  writeFileSync(join(dot, "config.worktree"), include);
  assert.equal(watch().verify(), true);
  const worktreeConfig = watch();
  git(repo, "config", "extensions.worktreeConfig", "true");
  assert.equal(worktreeConfig.verify(), false);
  defers(() => watch());
});

void test("G4: config and topology environment overrides defer before any Git call", (t) => {
  const { env, repo, watch } = fixture(t);
  const unexpected = () => {
    throw new Error("Git was invoked");
  };
  for (const [key, value] of Object.entries({
    GIT_DIR: ".git",
    GIT_WORK_TREE: ".",
    GIT_COMMON_DIR: ".git",
    GIT_CEILING_DIRECTORIES: "/tmp",
    GIT_DISCOVERY_ACROSS_FILESYSTEM: "1",
    GIT_NAMESPACE: "ns",
    GIT_CONFIG: "/other",
    GIT_CONFIG_PARAMETERS: "'a.b=c'",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_GLOBAL: "/other",
    GIT_CONFIG_SYSTEM: "/other",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "x",
    GIT_OBJECT_DIRECTORY: "objects",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "objects",
    GIT_GRAFT_FILE: "/other",
    GIT_SHALLOW_FILE: "/other",
    GIT_REPLACE_REF_BASE: "refs/replace/",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_QUARANTINE_PATH: "/other",
    GIT_EXEC_PATH: "/other",
    GIT_INDEX_FILE: "/other",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_GLOB_PATHSPECS: "1",
    GIT_NOGLOB_PATHSPECS: "1",
    GIT_ICASE_PATHSPECS: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_NOSYSTEM: "yes",
    HOME: "rel",
    XDG_CONFIG_HOME: "rel",
  }))
    defers(() => watch({ exec: unexpected }, repo, { ...env, [key]: value }));
  const mutable = { ...env, GIT_TERMINAL_PROMPT: "0" };
  const journal = watch({}, repo, mutable);
  mutable.GIT_TERMINAL_PROMPT = "1";
  assert.equal(journal.verify(), false);
});

void test("G5: real linked checkout seals its gitfile, commondir and both configs", async (t) => {
  for (const file of [".git", "commondir", "config", "config.worktree"]) {
    await t.test(file, (sub) => {
      const { dot, git, repo, worktree, watch } = fixture(sub);
      const { linked, gitDir } = worktree();
      git(repo, "config", "extensions.worktreeConfig", "true");
      git(linked, "config", "--worktree", "remote.origin.url", "fixture");
      assert.equal(watch({}, linked).verify(), true);
      const journal = watch({}, linked);
      const parent = file === ".git" ? linked : file === "config" ? dot : gitDir;
      appendFileSync(join(parent, file), "\n");
      assert.equal(journal.verify(), false);
    });
  }
});

void test("G6: all used configs are sealed and unsealed Git origins defer", async (t) => {
  await t.test("config updates", (sub) => {
    const { env, home, repo, git, watch } = fixture(sub);
    git(repo, "remote", "add", "origin", "fixture");
    const remote = watch();
    git(repo, "remote", "set-url", "origin", "updated");
    assert.equal(remote.verify(), false);
    mkdirSync(join(env.XDG_CONFIG_HOME, "git"), { recursive: true });
    for (const path of [join(home, ".gitconfig"), join(env.XDG_CONFIG_HOME, "git", "config")]) {
      writeFileSync(path, "[user] name = Fixture\n");
      const journal = watch();
      appendFileSync(path, "[user] email = test@example.invalid\n");
      assert.equal(journal.verify(), false);
    }
  });
  await t.test("unsealed origins", (sub) => {
    const { home, watch } = fixture(sub);
    const other = join(home, "other");
    writeFileSync(other, '[remote "origin"] url = fixture\n');
    for (const origin of ["command:", "file:" + other]) {
      defers(() =>
        watch({
          exec(request) {
            return request.args[0] === "config"
              ? {
                  kind: "exit",
                  status: 0,
                  stdout: new TextEncoder().encode(origin + "\0remote.origin.url\nfixture\0"),
                  stderr: new Uint8Array(),
                }
              : spawnTextExec(request);
          },
        }),
      );
    }
  });
});

void test("G7: HEAD, its branch, packed refs and nested remotes are sealed", (t) => {
  const { dot, repo, commit, git, watch } = fixture(t);
  commit();
  let journal = watch();
  commit();
  assert.equal(journal.verify(), false);
  journal = watch();
  git(repo, "checkout", "-qb", "other");
  assert.equal(journal.verify(), false);
  journal = watch();
  git(repo, "pack-refs", "--all");
  assert.equal(journal.verify(), false);
  const ref = "refs/remotes/foo/bar/HEAD";
  journal = watch();
  git(repo, "update-ref", ref, "HEAD");
  assert.equal(journal.verify(), false);
  journal = watch();
  git(repo, "update-ref", ref, "HEAD^");
  assert.equal(journal.verify(), false);
  journal = watch();
  git(repo, "update-ref", "-d", ref);
  assert.equal(journal.verify(), false);
  mkdirSync(join(dot, "refs/remotes/one"), { recursive: true });
  mkdirSync(join(dot, "refs/remotes/two"));
  defers(() => watch({ maxEntries: 1 }));
});

void test("G8: reftable directories and config are outside the files backend", (t) => {
  const { dot, repo, git, watch } = fixture(t);
  const journal = watch();
  const reftable = join(dot, "reftable");
  mkdirSync(reftable);
  assert.equal(journal.verify(), false);
  defers(() => watch());
  rmSync(reftable, { recursive: true });
  git(repo, "config", "extensions.refStorage", "reftable");
  defers(() => watch());
});

void test("G9: internal symlinks defer, and checkout symlink retargeting invalidates", async (t) => {
  for (const path of [
    ".git",
    ".git/objects",
    ".git/refs",
    ".git/refs/remotes",
    ".git/refs/heads",
    ".git/refs/heads/main",
    "gitDir",
    "commonDir",
  ]) {
    await t.test(path, (sub) => {
      const { repo, worktree, watch } = fixture(sub);
      const { linked, gitDir } = worktree();
      const root = path === "gitDir" ? linked : repo;
      const file =
        path === "gitDir" ? gitDir : path === "commonDir" ? join(repo, ".git") : join(repo, path);
      if (path === ".git/refs/remotes") mkdirSync(file);
      const journal = watch({}, path === "commonDir" ? linked : root);
      const moved = file + "-moved";
      renameSync(file, moved);
      symlinkSync(moved, file);
      assert.equal(journal.verify(), false);
      defers(() => watch({}, path === "commonDir" ? linked : root));
    });
  }
  await t.test("checkout alias", (sub) => {
    const { home, repo, worktree, watch } = fixture(sub);
    const { linked } = worktree();
    const alias = join(home, "alias");
    symlinkSync(repo, alias);
    const journal = watch({}, alias);
    rmSync(alias);
    symlinkSync(linked, alias);
    assert.equal(journal.verify(), false);
  });
});

void test("G10: linked worktree private config and packed-refs are unsupported", async (t) => {
  for (const mode of modes) {
    await t.test(mode, (sub) => {
      const { worktree, watch } = fixture(sub);
      const { linked, gitDir } = worktree();
      for (const file of mode === "refs" ? ["config", "packed-refs"] : ["config"]) {
        const journal = watch({ mode }, linked);
        const path = join(gitDir, file);
        writeFileSync(path, "");
        assert.equal(journal.verify(), false);
        defers(() => watch({ mode }, linked));
        rmSync(path);
      }
    });
  }
});

void test("G11: both oracle calls are confined to setup", (t) => {
  const { watch } = fixture(t);
  for (const mode of modes) {
    let calls = 0;
    let setup = true;
    const journal = watch({
      mode,
      exec(request) {
        calls++;
        assert.equal(setup, true);
        return spawnTextExec(request);
      },
    });
    assert.equal(calls, 2);
    setup = false;
    assert.equal(journal.verify(), true);
    assert.equal(calls, 2);
  }
});

void test("G12: legacy branches and remotes defer or invalidate in either mode", (t) => {
  const { dot, watch } = fixture(t);
  for (const mode of modes) {
    for (const name of ["branches", "remotes"]) {
      const journal = watch({ mode });
      const path = join(dot, name);
      mkdirSync(path);
      assert.equal(journal.verify(), false);
      defers(() => watch({ mode }));
      rmSync(path, { recursive: true });
    }
  }
});

void test("G13: HEAD chains track their targets and reject unsupported symrefs", (t) => {
  const { dot, git, repo, commit, watch } = fixture(t);
  commit();
  git(repo, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
  git(repo, "symbolic-ref", "HEAD", "refs/heads/alias");
  const journal = watch();
  commit();
  assert.equal(journal.verify(), false);
  git(repo, "symbolic-ref", "refs/heads/main", "refs/heads/alias");
  defers(() => watch());
  for (let depth = 0; depth < 9; depth++)
    writeFileSync(join(dot, "refs/heads", String(depth)), `ref: refs/heads/${depth + 1}\n`);
  const head = join(dot, "HEAD");
  for (const spec of [
    "ref: refs/heads/0",
    "ref: refs/worktree/x",
    "ref:refs/heads/main",
    "ref:\trefs/heads/main",
    "ref: refs/heads/main ",
    "ref: refs/heads/../config",
  ]) {
    writeFileSync(head, spec + "\n");
    defers(() => watch());
  }
});

void test("G14: a remote symref can leave refs/remotes and seals the target", (t) => {
  const { git, repo, commit, watch } = fixture(t);
  commit();
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/main");
  git(repo, "checkout", "-qb", "other");
  const journal = watch();
  commit();
  git(repo, "update-ref", "refs/heads/main", "HEAD");
  assert.equal(journal.verify(), false);
});

void test("G15: identity needs a real checkout even inside a parent repository", async (t) => {
  for (const path of [".git", ".git/HEAD", ".git/refs", ".git/objects", "invalid HEAD"]) {
    await t.test(path, (sub) => {
      const { repo, env, git, watch } = fixture(sub);
      const child = join(repo, "child");
      git(repo, "init", "-q", "-b", "main", child);
      const take = () => watch({ mode: "identity" }, child, env);
      const journal = take();
      if (path === "invalid HEAD")
        writeFileSync(join(child, ".git/HEAD"), " ref: refs/heads/main\n");
      else {
        rmSync(join(child, path), { recursive: true });
        if (path === ".git") mkdirSync(join(child, path));
      }
      assert.equal(journal.verify(), false);
      defers(take);
    });
  }
});

void test("G16: Git-reported bare and worktree settings defer, including in active worktree config", async (t) => {
  for (const worktreeConfig of [false, true]) {
    await t.test(String(worktreeConfig), (sub) => {
      const { dot, git, repo, watch } = fixture(sub);
      if (worktreeConfig) git(repo, "config", "extensions.worktreeConfig", "true");
      const path = join(dot, worktreeConfig ? "config.worktree" : "config");
      const original = worktreeConfig ? "" : readFileSync(path, "utf8");
      for (const option of [
        "worktree = /otro",
        `worktree = ${repo}`,
        "bare",
        "bare = 2",
        "bare = true",
        "bare = yes",
        "bare = on",
        "bare = 1",
      ]) {
        writeFileSync(path, original);
        const journal = watch();
        appendFileSync(path, "[core] " + option + "\n");
        assert.equal(journal.verify(), false);
        defers(() => watch());
      }
    });
  }
});

void test("G16: an ignored worktree config becomes relevant when enabled", (t) => {
  const { dot, repo, git, watch } = fixture(t);
  writeFileSync(join(dot, "config.worktree"), "[core] worktree = /otro\n");
  assert.equal(watch().verify(), true);
  const journal = watch();
  git(repo, "config", "extensions.worktreeConfig", "true");
  assert.equal(journal.verify(), false);
  defers(() => watch());
});

void test("G17: unrelated worktree, object and branch activity preserves both modes", (t) => {
  const { dot, git, repo, worktree, watch, commit } = fixture(t);
  const { linked, gitDir } = worktree();
  commit();
  for (const mode of modes) {
    const journal = watch({ mode });
    git(repo, "status", "--porcelain");
    const file = join(repo, "new");
    writeFileSync(file, "fixture " + mode);
    git(repo, "hash-object", "-w", file);
    rmSync(file);
    git(repo, "branch", "unrelated");
    git(repo, "update-ref", "refs/heads/unrelated", "HEAD^");
    git(repo, "update-ref", "-d", "refs/heads/unrelated");
    git(linked, "checkout", "--detach");
    assert.equal(journal.verify(), true);
    git(repo, "branch", "unrelated");
    const deleted = watch({ mode });
    git(repo, "branch", "-D", "unrelated");
    assert.equal(deleted.verify(), false);
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/linked\n");
    assert.equal(readFileSync(join(dot, "HEAD"), "utf8"), "ref: refs/heads/main\n");
  }
});

void test("G18: an unborn branch is valid until its first commit", (t) => {
  const { watch, commit } = fixture(t);
  assert.equal(watch().verify(), true);
  const journal = watch();
  commit();
  assert.equal(journal.verify(), false);
});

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
  const noSysOff = { ...env, GIT_CONFIG_NOSYSTEM: "false" };
  watchPlainGit(journal, repo, noSysOff, { mode: "identity", platform: "darwin" });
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
  watchPlainGit(jNosys, repo, { ...env, GIT_CONFIG_NOSYSTEM: "TRUE" }, {
    mode: "identity",
    platform: "darwin",
  });
  for (const path of macPaths) {
    assert.equal(probedNosys.includes(path), false, `expected ${path} skipped when NOSYSTEM=TRUE`);
  }
  assert.equal(jNosys.verify(), true);
});
