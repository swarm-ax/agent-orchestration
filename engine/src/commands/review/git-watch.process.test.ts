// Red-to-green tests G1-G20 for closed-world watchPlainGit (PR-J2b, Part of #618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { deferralReason } from "../shared/result.ts";
import { createReadJournal, watchPlainGit } from "./entry-e1.ts";

function withTemp(run: (dir: string, env: Record<string, string>) => void): void {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ao-git-watch-")));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  try {
    run(dir, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function gitOk(cwd: string, env: Record<string, string>, args: readonly string[]): string {
  const res = spawnSync("git", [...args], {
    cwd,
    env: {
      ...env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function initRepo(dir: string, env: Record<string, string>, name = "repo"): string {
  const repo = join(dir, name);
  mkdirSync(repo, { recursive: true });
  gitOk(repo, env, ["init", "-q"]);
  gitOk(repo, env, ["remote", "add", "origin", "https://github.com/acme/orchard.git"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  gitOk(repo, env, ["add", "README.md"]);
  gitOk(repo, env, ["commit", "-q", "-m", "init"]);
  return repo;
}

function assertDefers(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.notEqual(deferralReason(caught), undefined, `expected deferral, got: ${String(caught)}`);
}

void test("G1, G2, G3, G4: .git/commondir, alternates, config mutation without git spawn, include/includeIf defer", () => {
  withTemp((dir, env) => {
    const repo = initRepo(dir, env);

    // G1: .git directory with commondir pre-lock defers; created before verify() fails closed.
    const cm = join(repo, ".git", "commondir");
    writeFileSync(cm, ".\n");
    assertDefers(() => watchPlainGit(createReadJournal(), repo, env));
    unlinkSync(cm);
    const j1 = createReadJournal();
    watchPlainGit(j1, repo, env);
    writeFileSync(cm, ".\n");
    assert.equal(j1.verify(), false);
    unlinkSync(cm);

    // G2: alternates / http-alternates in history mode (present defers; created fails verify).
    for (const altName of ["alternates", "http-alternates"]) {
      const altPath = join(repo, ".git", "objects", "info", altName);
      mkdirSync(join(repo, ".git", "objects", "info"), { recursive: true });
      writeFileSync(altPath, "/tmp/other\n");
      assertDefers(() => watchPlainGit(createReadJournal(), repo, env, { mode: "history" }));
      unlinkSync(altPath);
      const j2 = createReadJournal();
      watchPlainGit(j2, repo, env, { mode: "history" });
      writeFileSync(altPath, "/tmp/other\n");
      assert.equal(j2.verify(), false);
      unlinkSync(altPath);
    }

    // G3 & G4: [include] / [includeIf] in any closed config defers pre-lock; post-watch edit fails verify.
    const cfgPath = join(repo, ".git", "config");
    const j3 = createReadJournal();
    watchPlainGit(j3, repo, env);
    appendFileSync(cfgPath, "[include]\n\tpath = ../extra.cfg\n");
    assert.equal(j3.verify(), false);
    assertDefers(() => watchPlainGit(createReadJournal(), repo, env));

    // Also test [includeIf] in ~/.gitconfig.
    const repoClean = initRepo(dir, env, "clean");
    const userCfg = join(env.HOME ?? dir, ".gitconfig");
    writeFileSync(userCfg, '[includeIf "gitdir:../"]\n\tpath = extra.cfg\n');
    assertDefers(() => watchPlainGit(createReadJournal(), repoClean, env));
    unlinkSync(userCfg);
  });
});

void test("G5 & G6: closed GIT_* env and history boundaries (shallow, grafts, refs/replace, promisor)", () => {
  withTemp((dir, env) => {
    const repo = initRepo(dir, env);

    // G5: every disallowed GIT_* var defers pre-lock.
    for (const [k, v] of [
      ["GIT_CONFIG_COUNT", "1"],
      ["GIT_CONFIG_PARAMETERS", "'user.name=x'"],
      ["GIT_CONFIG_GLOBAL", join(dir, "g.cfg")],
      ["GIT_CONFIG_SYSTEM", join(dir, "s.cfg")],
      ["GIT_DIR", join(repo, ".git")],
      ["GIT_WORK_TREE", repo],
      ["GIT_COMMON_DIR", join(repo, ".git")],
      ["GIT_OBJECT_DIRECTORY", join(repo, ".git", "objects")],
      ["GIT_ALTERNATE_OBJECT_DIRECTORIES", join(repo, ".git", "objects")],
    ] as const) {
      assertDefers(() => watchPlainGit(createReadJournal(), repo, { ...env, [k]: v }));
    }

    // G6: shallow, info/grafts, refs/replace in history mode (present defers; created fails verify).
    for (const rel of ["shallow", join("info", "grafts"), join("refs", "replace")]) {
      const p = join(repo, ".git", rel);
      const isDir = rel.endsWith("replace");
      if (isDir) mkdirSync(p, { recursive: true });
      else {
        mkdirSync(join(repo, ".git", "info"), { recursive: true });
        writeFileSync(p, "deadbeef\n");
      }
      assertDefers(() => watchPlainGit(createReadJournal(), repo, env, { mode: "history" }));
      rmSync(p, { recursive: true, force: true });
      const j6 = createReadJournal();
      watchPlainGit(j6, repo, env, { mode: "history" });
      if (isDir) mkdirSync(p, { recursive: true });
      else writeFileSync(p, "deadbeef\n");
      assert.equal(j6.verify(), false);
      rmSync(p, { recursive: true, force: true });
    }

    // G6: promisor / partialclonefilter in config defers in history mode.
    const cfgPath = join(repo, ".git", "config");
    appendFileSync(cfgPath, "\tpromisor = true\n\tpartialclonefilter = blob:none\n");
    assertDefers(() => watchPlainGit(createReadJournal(), repo, env, { mode: "history" }));
  });
});

void test("G7, G8, G12: linked worktree with worktreeConfig, remote/global config edits, worktree gitDir/config", () => {
  withTemp((dir, env) => {
    const repo = initRepo(dir, env);
    gitOk(repo, env, ["config", "extensions.worktreeConfig", "true"]);
    const wt = join(dir, "wt1");
    gitOk(repo, env, ["worktree", "add", "-q", "-b", "wt-branch", wt]);
    const wtGitDir = join(repo, ".git", "worktrees", "wt1");
    const wtCfg = join(wtGitDir, "config.worktree");
    writeFileSync(wtCfg, "[user]\n\tname = WT\n");

    // G7: clean linked worktree verifies true; edits to config.worktree, .git, commondir, common config fail.
    const jClean = createReadJournal();
    watchPlainGit(jClean, wt, env, { mode: "refs" });
    assert.equal(jClean.verify(), true);

    const jWtCfg = createReadJournal();
    watchPlainGit(jWtCfg, wt, env);
    writeFileSync(wtCfg, "[user]\n\tname = WT2\n");
    assert.equal(jWtCfg.verify(), false);

    // G12: <gitDir>/config in worktree present defers; created before verify fails.
    const wtPrivCfg = join(wtGitDir, "config");
    writeFileSync(wtPrivCfg, "[user]\n\tname = X\n");
    assertDefers(() => watchPlainGit(createReadJournal(), wt, env));
    unlinkSync(wtPrivCfg);
    const j12 = createReadJournal();
    watchPlainGit(j12, wt, env);
    writeFileSync(wtPrivCfg, "[user]\n\tname = X\n");
    assert.equal(j12.verify(), false);
    unlinkSync(wtPrivCfg);

    // G8: remote set-url and ~/.gitconfig / XDG_CONFIG_HOME/git/config edits fail verify.
    const jRem = createReadJournal();
    watchPlainGit(jRem, repo, env, { mode: "identity" });
    gitOk(repo, env, ["remote", "set-url", "origin", "https://github.com/acme/other.git"]);
    assert.equal(jRem.verify(), false);

    const xdg = join(dir, "xdg");
    mkdirSync(join(xdg, "git"), { recursive: true });
    const envXdg = { ...env, XDG_CONFIG_HOME: xdg };
    const jXdg = createReadJournal();
    watchPlainGit(jXdg, repo, envXdg, { mode: "identity" });
    writeFileSync(join(xdg, "git", "config"), "[user]\n\tname = XDG\n");
    assert.equal(jXdg.verify(), false);
  });
});

void test("G9, G10, G11, G13, G14: HEAD/refs/packed-refs, reftable, symlinks/cwd, looseShas, and 0 git spawns", () => {
  withTemp((dir, env) => {
    const repo = initRepo(dir, env);
    const repo2 = initRepo(dir, env, "repo2");

    // G9: HEAD / target ref / packed-refs / refs/remotes / refs/* in history mode.
    const jHead = createReadJournal();
    watchPlainGit(jHead, repo, env, { mode: "refs" });
    writeFileSync(join(repo, "f.txt"), "1\n");
    gitOk(repo, env, ["add", "f.txt"]);
    gitOk(repo, env, ["commit", "-q", "-m", "c2"]);
    assert.equal(jHead.verify(), false);

    const remRef = join(repo, ".git", "refs", "remotes", "origin", "main");
    mkdirSync(join(repo, ".git", "refs", "remotes", "origin"), { recursive: true });
    const headSha = gitOk(repo, env, ["rev-parse", "HEAD"]);
    writeFileSync(remRef, `${headSha}\n`);
    const jRemRef = createReadJournal();
    watchPlainGit(jRemRef, repo, env, { mode: "refs" });
    writeFileSync(remRef, `${"0".repeat(40)}\n`);
    assert.equal(jRemRef.verify(), false);

    const jHist = createReadJournal();
    watchPlainGit(jHist, repo, env, { mode: "history" });
    writeFileSync(join(repo, ".git", "refs", "heads", "other-branch"), `${headSha}\n`);
    assert.equal(jHist.verify(), false);

    // G10: reftable present defers; created before verify fails.
    const rt = join(repo2, ".git", "reftable");
    mkdirSync(rt);
    assertDefers(() => watchPlainGit(createReadJournal(), repo2, env));
    rmSync(rt, { recursive: true, force: true });
    const j10 = createReadJournal();
    watchPlainGit(j10, repo2, env);
    mkdirSync(rt);
    assert.equal(j10.verify(), false);
    rmSync(rt, { recursive: true, force: true });

    // G11: cwd symlink repoint and symlink in refs/remotes.
    const cwdLink = join(dir, "cwd-link");
    symlinkSync(repo, cwdLink);
    const jCwd = createReadJournal();
    watchPlainGit(jCwd, cwdLink, env);
    unlinkSync(cwdLink);
    symlinkSync(repo2, cwdLink);
    assert.equal(jCwd.verify(), false);

    const badRefLink = join(repo2, ".git", "refs", "remotes", "link");
    mkdirSync(join(repo2, ".git", "refs", "remotes"), { recursive: true });
    symlinkSync(join(repo2, ".git", "HEAD"), badRefLink);
    assertDefers(() => watchPlainGit(createReadJournal(), repo2, env, { mode: "refs" }));
    unlinkSync(badRefLink);

    // G13: looseShas appearing and disappearing in history mode.
    const up = initRepo(dir, env, "up");
    const clone = join(dir, "clone");
    gitOk(dir, env, ["clone", "-q", up, clone]);
    writeFileSync(join(up, "n.txt"), "new\n");
    gitOk(up, env, ["add", "n.txt"]);
    gitOk(up, env, ["commit", "-q", "-m", "new"]);
    const missingSha = gitOk(up, env, ["rev-parse", "HEAD"]);
    const jObj = createReadJournal();
    watchPlainGit(jObj, clone, env, { mode: "history", looseShas: [missingSha] });
    gitOk(clone, env, ["fetch", "-q", up, "HEAD"]);
    assert.equal(jObj.verify(), false);

    const jObjRm = createReadJournal();
    watchPlainGit(jObjRm, clone, env, { mode: "history", looseShas: [missingSha] });
    unlinkSync(join(clone, ".git", "objects", missingSha.slice(0, 2), missingSha.slice(2)));
    assert.equal(jObjRm.verify(), false);

    // G14: 0 git spawns in setup AND verify across identity, refs, and history (PATH="" cannot spawn git).
    const noPathEnv = { PATH: "", HOME: env.HOME, GIT_CONFIG_NOSYSTEM: "1" };
    for (const mode of ["identity", "refs", "history"] as const) {
      const j0 = createReadJournal();
      watchPlainGit(j0, repo2, noPathEnv, { mode });
      assert.equal(j0.verify(), true, mode);
    }
  });
});

void test("G15 & G16: worktrees/*/HEAD + commonDir/HEAD (history only) and legacy remotes/branches (all modes)", () => {
  withTemp((dir, env) => {
    const repo = initRepo(dir, env);
    const sha1 = gitOk(repo, env, ["rev-parse", "HEAD"]);
    writeFileSync(join(repo, "f2.txt"), "2\n");
    gitOk(repo, env, ["add", "f2.txt"]);
    gitOk(repo, env, ["commit", "-q", "-m", "c2"]);
    const sha2 = gitOk(repo, env, ["rev-parse", "HEAD"]);

    // G15(a): detached worktree HEAD update invalidates history mode, NOT refs mode.
    const wt1 = join(dir, "wt1");
    gitOk(repo, env, ["worktree", "add", "-q", "--detach", wt1, sha1]);
    const jHist = createReadJournal();
    watchPlainGit(jHist, repo, env, { mode: "history" });
    gitOk(wt1, env, ["update-ref", "--no-deref", "HEAD", sha2]);
    assert.equal(jHist.verify(), false, "G15a history should fail on other worktree HEAD change");

    const jRefs = createReadJournal();
    watchPlainGit(jRefs, repo, env, { mode: "refs" });
    gitOk(wt1, env, ["update-ref", "--no-deref", "HEAD", sha1]);
    assert.equal(jRefs.verify(), true, "G15a refs must ignore other worktree HEAD change");

    // G15(b): detached main checkout HEAD commit invalidates history watch from linked worktree.
    const jFromWt = createReadJournal();
    watchPlainGit(jFromWt, wt1, env, { mode: "history" });
    gitOk(repo, env, ["checkout", "-q", "--detach", sha1]);
    writeFileSync(join(repo, "f3.txt"), "3\n");
    gitOk(repo, env, ["add", "f3.txt"]);
    gitOk(repo, env, ["commit", "-q", "-m", "c3"]);
    assert.equal(
      jFromWt.verify(),
      false,
      "G15b history from wt must fail on commonDir/HEAD change",
    );

    // G15(c) & G15(d): adding/removing worktrees fails verify; > maxWorktrees defers pre-lock.
    const wt2 = join(dir, "wt2");
    const jAddWt = createReadJournal();
    watchPlainGit(jAddWt, repo, env, { mode: "history" });
    gitOk(repo, env, ["worktree", "add", "-q", "--detach", wt2, sha1]);
    assert.equal(jAddWt.verify(), false, "G15c adding worktree must fail verify");
    assertDefers(() =>
      watchPlainGit(createReadJournal(), repo, env, { mode: "history", maxWorktrees: 1 }),
    );
    const jRmWt = createReadJournal();
    watchPlainGit(jRmWt, repo, env, { mode: "history" });
    gitOk(repo, env, ["worktree", "remove", "--force", wt2]);
    assert.equal(jRmWt.verify(), false, "G15c removing worktree must fail verify");

    // G16: legacy remotes/ and branches/ defer pre-lock or fail verify in all modes.
    for (const legacy of ["remotes", "branches"] as const) {
      const p = join(repo, ".git", legacy);
      for (const mode of ["identity", "refs", "history"] as const) {
        mkdirSync(p);
        assertDefers(() => watchPlainGit(createReadJournal(), repo, env, { mode }));
        rmSync(p, { recursive: true, force: true });
        const j16 = createReadJournal();
        watchPlainGit(j16, repo, env, { mode });
        mkdirSync(p);
        assert.equal(j16.verify(), false, `G16 ${legacy} in ${mode}`);
        rmSync(p, { recursive: true, force: true });
      }
    }
  });
});

void test("G17 & G18: followSymrefChain from HEAD and from refs/remotes/* in refs mode", () => {
  withTemp((dir, env) => {
    const repo = initRepo(dir, env);
    const sha1 = gitOk(repo, env, ["rev-parse", "HEAD"]);
    writeFileSync(join(repo, "f2.txt"), "2\n");
    gitOk(repo, env, ["add", "f2.txt"]);
    gitOk(repo, env, ["commit", "-q", "-m", "c2"]);
    const sha2 = gitOk(repo, env, ["rev-parse", "HEAD"]);
    const heads = join(repo, ".git", "refs", "heads");

    // G17(a): HEAD -> refs/heads/alias -> refs/heads/real, moving real fails verify.
    writeFileSync(join(heads, "real"), `${sha1}\n`);
    writeFileSync(join(heads, "alias"), "ref: refs/heads/real\n");
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/alias\n");
    const jChain = createReadJournal();
    watchPlainGit(jChain, repo, env, { mode: "refs" });
    writeFileSync(join(heads, "real"), `${sha2}\n`);
    assert.equal(jChain.verify(), false, "G17a chained symref target edit must fail verify");

    // G18: refs/remotes/origin/HEAD -> refs/heads/real, moving real fails verify in refs mode.
    writeFileSync(join(repo, ".git", "HEAD"), `${sha1}\n`);
    const originDir = join(repo, ".git", "refs", "remotes", "origin");
    mkdirSync(originDir, { recursive: true });
    writeFileSync(join(originDir, "HEAD"), "ref: refs/heads/real\n");
    const jRemSym = createReadJournal();
    watchPlainGit(jRemSym, repo, env, { mode: "refs" });
    writeFileSync(join(heads, "real"), `${sha1}\n`);
    assert.equal(jRemSym.verify(), false, "G18 refs/remotes symref target edit must fail verify");
    unlinkSync(join(originDir, "HEAD"));

    // G17(b): cycle and depth > 8 defer pre-lock.
    writeFileSync(join(heads, "cyc-a"), "ref: refs/heads/cyc-b\n");
    writeFileSync(join(heads, "cyc-b"), "ref: refs/heads/cyc-a\n");
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/cyc-a\n");
    assertDefers(() => watchPlainGit(createReadJournal(), repo, env, { mode: "refs" }));

    for (let i = 0; i < 9; i++) {
      const next = i < 8 ? `ref: refs/heads/d${i + 1}\n` : `${sha1}\n`;
      writeFileSync(join(heads, `d${i}`), next);
    }
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/d0\n");
    assertDefers(() => watchPlainGit(createReadJournal(), repo, env, { mode: "refs" }));

    // G17(c): per-worktree symref target defers pre-lock.
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/worktree/tmp\n");
    assertDefers(() => watchPlainGit(createReadJournal(), repo, env, { mode: "refs" }));
  });
});

void test("G19 & G20: is_git_directory validity in identity mode and bare/worktree/refStorage config defer", () => {
  withTemp((dir, env) => {
    // G19: empty or incomplete .git/ inside a parent git repo defers pre-lock in identity mode.
    const parent = initRepo(dir, env, "parent");
    for (const bad of ["empty", "no-objects", "no-refs", "bad-head"] as const) {
      const sub = join(parent, `sub-${bad}`);
      mkdirSync(join(sub, ".git"), { recursive: true });
      if (bad !== "empty") {
        if (bad !== "no-objects") mkdirSync(join(sub, ".git", "objects"));
        if (bad !== "no-refs") mkdirSync(join(sub, ".git", "refs"));
        writeFileSync(
          join(sub, ".git", "HEAD"),
          bad === "bad-head" ? "garbage\n" : "ref: refs/heads/main\n",
        );
      }
      assertDefers(() => watchPlainGit(createReadJournal(), sub, env, { mode: "identity" }));
    }

    // G19 post-watch invalidation: deleting objects/ or corrupting HEAD fails verify in identity mode.
    const subOk = initRepo(parent, env, "sub-ok");
    const jDelObj = createReadJournal();
    watchPlainGit(jDelObj, subOk, env, { mode: "identity" });
    rmSync(join(subOk, ".git", "objects"), { recursive: true, force: true });
    assert.equal(jDelObj.verify(), false, "G19 deleting objects/ must fail verify");
    mkdirSync(join(subOk, ".git", "objects"));

    const jBadHead = createReadJournal();
    watchPlainGit(jBadHead, subOk, env, { mode: "identity" });
    writeFileSync(join(subOk, ".git", "HEAD"), "garbage\n");
    assert.equal(jBadHead.verify(), false, "G19 corrupting HEAD must fail verify");

    // G20: bare = true, worktree = ..., refStorage = ... defer pre-lock or fail verify.
    const repo = initRepo(dir, env, "cfg-repo");
    const cfgPath = join(repo, ".git", "config");
    const origCfg = "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n";
    for (const badLine of [
      "[core]\n\tbare = true\n",
      "[core]\n\tworktree = /other\n",
      "[extensions]\n\trefStorage = reftable\n",
    ] as const) {
      writeFileSync(cfgPath, origCfg);
      const j20 = createReadJournal();
      watchPlainGit(j20, repo, env, { mode: "identity" });
      appendFileSync(cfgPath, badLine);
      assert.equal(j20.verify(), false, `G20 adding ${badLine.trim()} must fail verify`);
      assertDefers(() => watchPlainGit(createReadJournal(), repo, env, { mode: "identity" }));
    }
    writeFileSync(cfgPath, origCfg);

    // G20 in config.worktree too.
    gitOk(repo, env, ["config", "extensions.worktreeConfig", "true"]);
    const wt = join(dir, "wt-cfg");
    gitOk(repo, env, ["worktree", "add", "-q", "-b", "wt-cfg-b", wt]);
    writeFileSync(
      join(repo, ".git", "worktrees", "wt-cfg", "config.worktree"),
      "[core]\n\tworktree = /other\n",
    );
    assertDefers(() => watchPlainGit(createReadJournal(), wt, env, { mode: "identity" }));
  });
});
