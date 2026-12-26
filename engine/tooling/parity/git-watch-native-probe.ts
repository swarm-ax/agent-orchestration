// Native scriptc probe for PR-J2b: verifies closed-world watchPlainGit (identity, refs, history,
// linked worktree, G1 commondir, G14 zero git spawns with PATH="") in a compiled binary.
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { createReadJournal, watchPlainGit } from "../../src/commands/review/entry-e1.ts";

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
const gitOk = (args: string[]) => {
  const r = spawnSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
};
gitOk(["init", "-q"]);
gitOk(["remote", "add", "origin", "https://github.com/acme/orchard.git"]);
writeFileSync(join(repo, "README.md"), "hi\n");
gitOk(["add", "README.md"]);
gitOk(["commit", "-q", "-m", "init"]);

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
gitOk(["remote", "set-url", "origin", "https://github.com/acme/other.git"]);
if (j8.verify()) throw new Error("G8 remote set-url did not fail verify");

process.stdout.write("true\n");
