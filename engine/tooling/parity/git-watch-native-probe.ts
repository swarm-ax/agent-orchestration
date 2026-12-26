// Native scriptc probe for PR-J2b: verifies closed-world watchPlainGit (identity, refs, history,
// G1 commondir, G8 remote, G14 zero git spawns, G15 worktree HEAD, G16 remotes, G17/G18 symrefs,
// G19 is_git_directory, G20 bare config) in a compiled binary.
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { createReadJournal, watchPlainGit } from "../../src/commands/review/entry-e1.ts";
import { deferralReason } from "../../src/commands/shared/result.ts";

const dir = realpathSync.native(process.argv[2] ?? "/tmp");
const home = join(dir, "home");
const repo = join(dir, "repo");
mkdirSync(home, { recursive: true });
mkdirSync(repo, { recursive: true });
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
};
const gitEnv = {
  ...env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const gitOk = (cwd: string, args: string[]) => {
  const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return r.stdout.trim();
};
const mustDefer = (label: string, fn: () => void) => {
  try {
    fn();
  } catch (err) {
    if (deferralReason(err) !== undefined) return;
    throw new Error(`${label} threw non-deferral: ${String(err)}`);
  }
  throw new Error(`${label} did not defer`);
};

gitOk(repo, ["init", "-q"]);
gitOk(repo, ["remote", "add", "origin", "https://github.com/acme/orchard.git"]);
writeFileSync(join(repo, "README.md"), "hi\n");
gitOk(repo, ["add", "README.md"]);
gitOk(repo, ["commit", "-q", "-m", "init"]);
const sha1 = gitOk(repo, ["rev-parse", "HEAD"]);
writeFileSync(join(repo, "f2.txt"), "2\n");
gitOk(repo, ["add", "f2.txt"]);
gitOk(repo, ["commit", "-q", "-m", "c2"]);
const sha2 = gitOk(repo, ["rev-parse", "HEAD"]);

// 1. G14: identity, refs, and history modes succeed with PATH="" (0 git spawns).
const noPathEnv: Record<string, string> = { PATH: "", HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
for (const mode of ["identity", "refs", "history"] as const) {
  const j = createReadJournal();
  watchPlainGit(j, repo, noPathEnv, { mode });
  if (!j.verify()) throw new Error(`clean verify failed for ${mode}`);
}

// 2. G1: creating .git/commondir fails verify().
const j1 = createReadJournal();
watchPlainGit(j1, repo, noPathEnv, { mode: "refs" });
const cm = join(repo, ".git", "commondir");
writeFileSync(cm, ".\n");
if (j1.verify()) throw new Error("G1 commondir did not fail verify");
unlinkSync(cm);

// 3. G8: remote set-url fails verify().
const j8 = createReadJournal();
watchPlainGit(j8, repo, noPathEnv, { mode: "identity" });
gitOk(repo, ["remote", "set-url", "origin", "https://github.com/acme/other.git"]);
if (j8.verify()) throw new Error("G8 remote set-url did not fail verify");

// 4. G15: detached worktree HEAD update fails history verify, passes refs verify.
const wt = join(dir, "wt1");
gitOk(repo, ["worktree", "add", "-q", "--detach", wt, sha1]);
const j15h = createReadJournal();
watchPlainGit(j15h, repo, noPathEnv, { mode: "history" });
gitOk(wt, ["update-ref", "--no-deref", "HEAD", sha2]);
if (j15h.verify()) throw new Error("G15 history did not fail on worktree HEAD change");
const j15r = createReadJournal();
watchPlainGit(j15r, repo, noPathEnv, { mode: "refs" });
gitOk(wt, ["update-ref", "--no-deref", "HEAD", sha1]);
if (!j15r.verify()) throw new Error("G15 refs should ignore worktree HEAD change");

// 5. G16: .git/remotes created fails verify in identity mode.
const j16 = createReadJournal();
watchPlainGit(j16, repo, noPathEnv, { mode: "identity" });
mkdirSync(join(repo, ".git", "remotes"));
if (j16.verify()) throw new Error("G16 remotes did not fail verify");
rmSync(join(repo, ".git", "remotes"), { recursive: true, force: true });

// 6. G17/G18: refs/remotes symref escaping to refs/heads/real fails verify when real moves.
const heads = join(repo, ".git", "refs", "heads");
writeFileSync(join(heads, "real"), `${sha1}\n`);
mkdirSync(join(repo, ".git", "refs", "remotes", "origin"), { recursive: true });
writeFileSync(join(repo, ".git", "refs", "remotes", "origin", "HEAD"), "ref: refs/heads/real\n");
const j18 = createReadJournal();
watchPlainGit(j18, repo, noPathEnv, { mode: "refs" });
writeFileSync(join(heads, "real"), `${sha2}\n`);
if (j18.verify()) throw new Error("G18 symref target move did not fail verify");

// 7. G19 & G20: empty .git/ and bare=true config defer pre-lock.
const badRepo = join(repo, "sub-empty");
mkdirSync(join(badRepo, ".git"), { recursive: true });
mustDefer("G19", () =>
  watchPlainGit(createReadJournal(), badRepo, noPathEnv, { mode: "identity" }),
);
writeFileSync(join(repo, ".git", "config"), "[core]\n\tbare = true\n");
mustDefer("G20", () => watchPlainGit(createReadJournal(), repo, noPathEnv, { mode: "identity" }));

process.stdout.write("true\n");
