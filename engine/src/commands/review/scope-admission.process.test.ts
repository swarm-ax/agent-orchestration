// Admission input checks for native scope receipts, including linked worktrees and pre-lock edits.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { ReviewsLockBudget, reviewsLockBudget, underReviewsLock } from "./reviews-lock.ts";
import { runScopeCommand } from "./scope-cli.ts";

const box = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-scope-admission-"));
after(() => rmSync(box, { recursive: true, force: true }));

const repo = join(box, "widget");
mkdirSync(repo);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: join(box, "home"),
  AO_HOST_ID: "fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

git(repo, "init", "-q", "-b", "main", "--template=");
git(repo, "commit", "-q", "--allow-empty", "-m", "base");
const base = git(repo, "rev-parse", "HEAD");
git(repo, "commit", "-q", "--allow-empty", "-m", "head");
const head = git(repo, "rev-parse", "HEAD");
git(repo, "remote", "add", "origin", "https://github.com/acme/widget.git");
git(repo, "update-ref", "refs/remotes/origin/main", head);
git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

const worktree = join(box, "widget-wt");
git(repo, "worktree", "add", "-q", "-b", "wt-branch", worktree, "HEAD");
const wtGitLine = readFileSync(join(worktree, ".git"), "utf8").trim();
const wtGitDir = resolve(
  worktree,
  wtGitLine.startsWith("gitdir: ") ? wtGitLine.slice(8) : wtGitLine,
);

const assets = join(box, "assets.yaml");
let ledgers = 0;
function ledger(): string {
  const dir = join(box, `run-${String(ledgers++)}`);
  mkdirSync(dir);
  const path = join(dir, "ledger.jsonl");
  writeFileSync(path, "");
  underReviewsLock(realpathSync(path), undefined, () => undefined);
  copyFileSync(`${path}.reviews.lock.sqlite`, `${path}.write.lock.sqlite`);
  return path;
}

function scopeArgv(path: string): string[] {
  return [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    "item 1",
    "--ledger",
    path,
    "--assets",
    assets,
    "--author-role",
    "implementer",
    "--author",
    "claude:claude-opus-5-5@high",
  ];
}

function runInjected(
  t: test.TestContext,
  cwd: string,
  lockSuffix: ".reviews.lock.sqlite" | ".write.lock.sqlite",
  targetFile: string,
  mutate: (file: string) => void,
) {
  writeFileSync(assets, "version: 1\n");
  const before = existsSync(targetFile) ? readFileSync(targetFile) : undefined;
  t.after(() => {
    if (before !== undefined) writeFileSync(targetFile, before);
    else rmSync(targetFile, { force: true });
  });
  const path = ledger();
  const budget = reviewsLockBudget(env);
  const lock = budget.lock.bind(budget);
  t.mock.method(ReviewsLockBudget.prototype, "lock", (name: string, work: () => unknown) => {
    if (lockSuffix === ".reviews.lock.sqlite" && name.endsWith(lockSuffix)) mutate(targetFile);
    return lock(name, () => {
      if (lockSuffix === ".write.lock.sqlite" && name.endsWith(lockSuffix)) mutate(targetFile);
      return work();
    });
  });
  const result = runScopeCommand(scopeArgv(path), { cwd, env });
  return { result, path };
}

for (const [name, cwd, targetFile, mutate] of [
  [
    "gitdir file in a linked worktree",
    worktree,
    join(worktree, ".git"),
    (file: string) => writeFileSync(file, readFileSync(file, "utf8") + "\n"),
  ],
  [
    "commondir in a linked worktree",
    worktree,
    join(wtGitDir, "commondir"),
    (file: string) => writeFileSync(file, "./" + readFileSync(file, "utf8")),
  ],
  [
    "config.worktree in a linked worktree",
    worktree,
    join(wtGitDir, "config.worktree"),
    (file: string) => writeFileSync(file, "[core]\n\tbare = false\n"),
  ],
  [
    "packed-refs",
    repo,
    join(repo, ".git/packed-refs"),
    (file: string) =>
      writeFileSync(file, `# pack-refs with: peeled fully-peeled sorted\n${base} refs/tags/v0\n`),
  ],
  [
    "origin/HEAD rewritten with same target",
    repo,
    join(repo, ".git/refs/remotes/origin/HEAD"),
    (file: string) => writeFileSync(file, readFileSync(file, "utf8") + "\n"),
  ],
  [
    "origin/HEAD changed",
    repo,
    join(repo, ".git/refs/remotes/origin/HEAD"),
    (file: string) => writeFileSync(file, `${base}\n`),
  ],
  [
    "origin/HEAD deleted",
    repo,
    join(repo, ".git/refs/remotes/origin/HEAD"),
    (file: string) => rmSync(file, { force: true }),
  ],
] as const) {
  void test(`scope refuses late ${name}`, (t) => {
    const { result, path } = runInjected(t, cwd, ".write.lock.sqlite", targetFile, mutate);
    assert.ok(result.status === "handled" && result.exitCode === 1, JSON.stringify(result));
    assert.ok(result.stdout.includes("identity evidence changed"), result.stdout);
    assert.equal(readFileSync(path, "utf8"), "");
  });
}

void test("scope refuses an input change in the window before the reviews lock", (t) => {
  const { result, path } = runInjected(
    t,
    repo,
    ".reviews.lock.sqlite",
    join(repo, "AGENTS.md"),
    (file) => writeFileSync(file, "# Changed before lock\n"),
  );
  assert.ok(result.status === "handled" && result.exitCode === 1, JSON.stringify(result));
  assert.ok(result.stdout.includes("identity evidence changed"), result.stdout);
  assert.equal(readFileSync(path, "utf8"), "");
});

void test("scope accepts a branch-only Git config edit (declared difference from Python)", (t) => {
  const configFile = join(repo, ".git/config");
  const { result, path } = runInjected(t, repo, ".write.lock.sqlite", configFile, (file) =>
    writeFileSync(
      file,
      readFileSync(file, "utf8") +
        '\n[branch "feature"]\n\tremote = origin\n\tmerge = refs/heads/feature\n',
    ),
  );
  assert.ok(result.status === "handled" && result.exitCode === 0, JSON.stringify(result));
  const rows = readFileSync(path, "utf8").trim().split("\n");
  assert.equal(rows.length, 1);
  assert.ok(rows[0]?.includes('"event":"implementation"') === true);
});
