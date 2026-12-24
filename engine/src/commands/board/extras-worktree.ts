// `worktree_advisory` without `--repo`: it prints only from this checkout's own summary file.
import { createHash } from "node:crypto";
import { readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import { spawnTextExec } from "../../core/entry.ts";
import { runGit } from "../../core/git-exec.ts";
import { deferNow } from "../selection/types.ts";
import { absent, type BoardEnv } from "./sandbox.ts";

export function noWorktreeSummary(env: BoardEnv, dir: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    deferNow("assets directory unreadable");
  }
  if (!names.some((name) => name.startsWith(".worktrees-"))) return;
  const git = runGit(spawnTextExec, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: resolve(env.cwd),
    env: env.env ?? process.env,
  });
  if (git.code !== 0) return;
  const identity = createHash("sha256").update(realpathSync(git.stdout.trim())).digest("hex");
  if (!absent(join(dir, `.worktrees-${identity}.json`))) deferNow("worktree advisory needs Python");
}
