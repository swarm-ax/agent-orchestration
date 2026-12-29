import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";

import { watchDispatchGit } from "../../commands-dispatch/dispatch-ledger.ts";
import { watchSelectCheckouts } from "../../commands-routing/select-journal.ts";
import { createReadJournal, watchPlainGit } from "./entry-e1.ts";

function fixture(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ao-git-watch-scoped-")));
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
  git(repo, "remote", "add", "origin", "https://github.com/acme/orchard.git");
  const commit = (msg = "fixture") => git(repo, "commit", "-q", "--allow-empty", "-m", msg);
  commit("c1");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  function watchDispatch(root = repo) {
    const journal = createReadJournal();
    watchDispatchGit(journal, root, root, env);
    return journal;
  }
  function watchSelect(root = repo) {
    const journal = createReadJournal();
    const defer = watchSelectCheckouts(journal, [root], {
      cwd: root,
      repoRoot: root,
      assetsPath: join(home, "assets.yaml"),
      env,
    });
    assert.equal(defer, undefined);
    return journal;
  }
  return { home, env, repo, dot, commit, git, watchDispatch, watchSelect };
}

void test("scoped git watch keeps answer on touch .git/config and new branch.* section", (t) => {
  const { dot, watchDispatch, watchSelect } = fixture(t);
  const config = join(dot, "config");

  for (const watch of [watchSelect, watchDispatch]) {
    const jTouch = watch();
    const future = new Date(Date.now() + 60_000);
    utimesSync(config, future, future);
    assert.equal(jTouch.verify(), true, "touch .git/config must keep verify() === true");

    const jBranch = watch();
    appendFileSync(
      config,
      '\n[branch "feat-unrelated"]\n\tremote = origin\n\tmerge = refs/heads/feat-unrelated\n',
    );
    assert.equal(jBranch.verify(), true, "adding branch.* section must keep verify() === true");
  }
});

void test("scoped git watch ignores unrelated remote refs and unrelated packed-refs updates", (t) => {
  const { dot, repo, git, watchDispatch, watchSelect } = fixture(t);
  const headSha = git(repo, "rev-parse", "HEAD");

  for (const watch of [watchSelect, watchDispatch]) {
    const jUnrelated = watch();
    git(repo, "update-ref", "refs/remotes/origin/other-branch", headSha);
    assert.equal(jUnrelated.verify(), true, "unrelated refs/remotes/* add must keep true");

    const jDelete = watch();
    git(repo, "update-ref", "-d", "refs/remotes/origin/other-branch");
    assert.equal(jDelete.verify(), true, "unrelated refs/remotes/* delete must keep true");

    git(repo, "update-ref", "refs/remotes/origin/packed-other", headSha);
    const repack = watch();
    git(repo, "pack-refs", "--all");
    assert.equal(repack.verify(), true, "packing unchanged tips must keep the answer");
    const jPacked = watch();
    appendFileSync(join(dot, "packed-refs"), `${headSha} refs/remotes/origin/another-unrelated\n`);
    assert.equal(jPacked.verify(), true, "unrelated packed-refs line must keep true");
  }
});

void test("scoped git watch invalidates on identity-affecting .git/config changes", (t) => {
  const { dot, repo, git, watchSelect } = fixture(t);
  const config = join(dot, "config");
  const baseConfig = readFileSync(config, "utf8");

  const mutations: [string, () => void][] = [
    ["remote.*.url", () => git(repo, "remote", "set-url", "origin", "https://github.com/o/x.git")],
    [
      "remote.*.pushurl",
      () => git(repo, "config", "remote.origin.pushurl", "git@github.com:o/x.git"),
    ],
    [
      "url.*.insteadOf",
      () => git(repo, "config", "url.https://alt.example/.insteadOf", "https://github.com/"),
    ],
    [
      "url.*.pushInsteadOf",
      () => git(repo, "config", "url.git@alt.example:.pushInsteadOf", "https://github.com/"),
    ],
    ["include", () => appendFileSync(config, "\n[include]\n\tpath = ../extra.cfg\n")],
    [
      "includeIf",
      () => appendFileSync(config, '\n[includeIf "gitdir:/nope/"]\n\tpath = extra.cfg\n'),
    ],
    ["extensions.worktreeConfig", () => git(repo, "config", "extensions.worktreeConfig", "true")],
    [
      "config.worktree created",
      () => writeFileSync(join(dot, "config.worktree"), "[core]\n\tworktree = /tmp\n"),
    ],
    ["malformed syntax", () => appendFileSync(config, "\n[broken\n")],
    ["unclosed quote", () => appendFileSync(config, '\n[branch "x"]\n\tdesc = "unclosed\n')],
    ["non-UTF-8", () => appendFileSync(config, Buffer.from([0x0a, 0xff, 0xfe, 0x0a]))],
  ];

  for (const [label, mutate] of mutations) {
    writeFileSync(config, baseConfig);
    rmSync(join(dot, "config.worktree"), { force: true });
    const journal = watchSelect();
    mutate();
    assert.equal(journal.verify(), false, `${label} must invalidate`);
  }

  // Unreadable config fails closed.
  writeFileSync(config, baseConfig);
  const jUnreadable = watchSelect();
  chmodSync(config, 0o000);
  try {
    assert.equal(jUnreadable.verify(), false, "unreadable .git/config must fail closed");
  } finally {
    chmodSync(config, 0o644);
  }

  // Symlink swap on .git/config fails closed.
  writeFileSync(config, baseConfig);
  const jSymlink = watchSelect();
  const moved = join(dot, "config.moved");
  renameSync(config, moved);
  symlinkSync(moved, config);
  assert.equal(jSymlink.verify(), false, "symlink swap on .git/config must fail closed");
});

void test("scoped git watch invalidates when target remote ref or HEAD changes", (t) => {
  const { dot, env, repo, commit, git, watchSelect } = fixture(t);
  commit("c2");
  const c2 = git(repo, "rev-parse", "HEAD");
  const c1 = git(repo, "rev-parse", "HEAD^");

  const jHead = watchSelect();
  commit("c3");
  assert.equal(jHead.verify(), false, "HEAD commit must invalidate");

  const jTargetRemote = watchSelect();
  git(repo, "update-ref", "refs/remotes/origin/main", c2);
  assert.equal(jTargetRemote.verify(), false, "target remote ref update must invalidate");

  // Packed target ref mutation must invalidate.
  git(repo, "pack-refs", "--all");
  const jPackedTarget = watchSelect();
  const packed = readFileSync(join(dot, "packed-refs"), "utf8").replace(
    `${c2} refs/remotes/origin/main`,
    `${c1} refs/remotes/origin/main`,
  );
  writeFileSync(join(dot, "packed-refs"), packed);
  assert.equal(jPackedTarget.verify(), false, "packed target remote ref change must invalidate");

  // Direct watchPlainGit keeps strict default when scoped is not set.
  const jStrict = createReadJournal();
  watchPlainGit(jStrict, repo, env, { mode: "refs" });
  appendFileSync(join(dot, "config"), "\n");
  assert.equal(jStrict.verify(), false);
});

const oid = "a".repeat(40);
const other = oid + " refs/heads/other";
for (const [name, text] of [
  ["orphan peel", "^" + oid + "\n"],
  ["consecutive peels", other + "\n^" + oid + "\n^" + oid + "\n"],
  ["CRLF", other + "\r\n"],
] as const) {
  void test("reject malformed packed refs: " + name, (t) => {
    const { dot, watchSelect } = fixture(t);
    const journal = watchSelect();
    writeFileSync(join(dot, "packed-refs"), text);
    assert.equal(journal.verify(), false);
  });
}
