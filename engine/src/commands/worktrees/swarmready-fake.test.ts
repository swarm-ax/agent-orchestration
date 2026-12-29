// A git checkout with one linked worktree and a scripted `swarmready` on PATH, laid out as its npm
// package so that its version is known. Every call is logged; the script removes nothing unless a
// test's body does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import pinned from "../../../contracts/swarmready-tools.json" with { type: "json" };

/** PATH without any real `swarmready` (`pnpm exec` adds one). */
export const cleanPath = (process.env.PATH ?? "/usr/bin:/bin")
  .split(":")
  .filter((dir) => dir !== "" && !fs.existsSync(join(dir, "swarmready")))
  .join(":");

export type FakeHost = {
  top: string;
  repo: string;
  tree: string;
  assets: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  head: string;
  calls: () => string[];
};

export function fakeHost(t: TestContext, script?: string): FakeHost {
  const top = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "swarmready-host-")));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const repo = join(top, "repo");
  const tree = join(top, "linked");
  const assets = join(top, "assets.yaml");
  const log = join(top, "calls");
  fs.writeFileSync(assets, "");
  const env: Record<string, string> = {
    PATH: cleanPath,
    HOME: top,
    XDG_CACHE_HOME: join(top, "cache"),
    XDG_CONFIG_HOME: join(top, "config"),
    GIT_CONFIG_NOSYSTEM: "1",
    CALLS: log,
  };
  const git = (...args: string[]) => {
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const run = spawnSync("git", ["-C", repo, ...who, ...args], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "c");
  git("worktree", "add", "-q", "-b", "topic", tree);
  // Only `topic` points at the merged head.
  git("-C", tree, "commit", "-q", "--allow-empty", "-m", "topic");
  if (script !== undefined) {
    const root = join(top, "package");
    fs.mkdirSync(join(root, "bin"), { recursive: true });
    fs.writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@swarm-ax/swarmready-tools",
        version: pinned.version,
        bin: { swarmready: "bin/swarmready" },
      }),
    );
    const body = `#!/bin/sh\nprintf '%s\\n' "$*" >>"$CALLS"\n${script}\n`;
    fs.writeFileSync(join(root, "bin/swarmready"), body, { mode: 0o755 });
    fs.symlinkSync(join(root, "bin/swarmready"), join(top, "swarmready"));
    env.PATH = `${top}:${cleanPath}`;
  }
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  const head = git("rev-parse", "topic");
  return { top, repo, tree, assets, env, git, head, calls };
}

/** A script that answers every call with `rows`. */
export const answers = (rows: object[]): string =>
  `printf '%s' '${JSON.stringify({ data: rows, error: null })}'`;
