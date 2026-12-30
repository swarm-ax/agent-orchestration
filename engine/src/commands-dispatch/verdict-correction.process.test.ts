// The `Prod-remote` of the default branch names another remote: its policy is the target's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { setRpcNoStdin } from "../stdin-handover.ts";
import { readArgs } from "./result.ts";
import { targetCorrection } from "./verdict-correction.ts";
import { correctedCycle } from "./verdict-final-cycle.ts";

const PLAIN = "## Orchestration\n\n- Repo-name: r\n";
const PROD = `${PLAIN}- Prod-remote: upstream\n`;
const ONCE = '- Review-options: {"post_cap_fix_review": "once"}\n';

void test("the Prod-remote target's policy is read", () => {
  const work = mkdtempSync("/tmp/dispatch-prod-");
  const env = { PATH: process.env.PATH, HOME: work };
  const git = (...args: string[]): string => {
    const all = ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args];
    return spawnSync("git", all, { env, encoding: "utf8" }).stdout.trim();
  };
  const commit = (text: string): string => {
    writeFileSync(join(work, "AGENTS.md"), text);
    git("add", "AGENTS.md");
    git("commit", "-qm", "policy", "--allow-empty");
    return git("rev-parse", "HEAD");
  };
  const tracked = (remote: string): void => {
    git("update-ref", `refs/remotes/${remote}/main`, "HEAD");
    git("symbolic-ref", `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/main`);
  };
  try {
    git("init", "-q");
    git("remote", "add", "origin", "git@github.com:o/r.git");
    git("remote", "add", "upstream", "git@github.com:o/up.git");
    const base = commit(PROD);
    tracked("origin");
    commit(PLAIN + ONCE);
    tracked("upstream");
    git("checkout", "-q", "--detach", base);
    const head = commit(PLAIN);
    const args = ["--ref", "task-1", "--base", base, "--head", head];
    const where = { cwd: work, repoRoot: work, assetsPath: join(work, "assets.yaml"), env };
    const parsed = readArgs(args, ["--ref", "--base", "--head"], []);
    assert.throws(() => targetCorrection(new Map(), where, parsed), {
      message: "the Prod-remote target is unknown",
    });
    const confirmed = new Map([["preferences", new Map([["prod_remote", "upstream"]])]]);
    const { tip, once } = targetCorrection(confirmed, where, parsed);
    assert.equal(tip, git("rev-parse", "refs/remotes/upstream/main"));
    assert.deepEqual(once?.policy["Review-options"], { post_cap_fix_review: "once" });
    git("checkout", "-q", "--detach", base);
    commit(PROD + ONCE);
    tracked("origin");
    assert.throws(() => targetCorrection(new Map(), where, parsed), {
      message: "the Prod-remote target is unknown",
    });
    assert.equal(targetCorrection(confirmed, where, parsed).tip, tip);
    // A target that names itself confirms the redirect without a preference.
    commit(PROD + ONCE);
    tracked("upstream");
    const own = targetCorrection(new Map(), where, parsed);
    assert.equal(own.tip, git("rev-parse", "refs/remotes/upstream/main"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

void test("the correction check refuses a special checkout policy", () => {
  const work = mkdtempSync("/tmp/dispatch-special-");
  const env = { PATH: process.env.PATH, HOME: work };
  const git = (...args: string[]): string => {
    const all = ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args];
    return spawnSync("git", all, { env, encoding: "utf8" }).stdout.trim();
  };
  const prior = setRpcNoStdin(true);
  try {
    git("init", "-q");
    git("remote", "add", "origin", "git@github.com:o/r.git");
    writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
    git("add", "AGENTS.md");
    git("commit", "-qm", "policy");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const head = git("rev-parse", "HEAD");
    rmSync(join(work, "AGENTS.md"));
    // A character device reads as empty, so only the descriptor check can refuse it.
    symlinkSync("/dev/null", join(work, "AGENTS.md"));
    const where = { cwd: work, repoRoot: work, assetsPath: join(work, "assets.yaml"), env };
    const args = ["--ref", "task-1", "--base", head, "--head", head];
    const parsed = readArgs(args, ["--ref", "--base", "--head"], []);
    assert.throws(() => targetCorrection(new Map(), where, parsed), {
      message: "unreadable repo policy",
    });
  } finally {
    setRpcNoStdin(prior);
    rmSync(work, { recursive: true, force: true });
  }
});

void test("the once preference stands without a target policy", () => {
  const work = mkdtempSync("/tmp/dispatch-preferred-");
  const env = { PATH: process.env.PATH, HOME: work };
  try {
    spawnSync("git", ["-C", work, "init", "-q"], { env });
    const where = { cwd: work, repoRoot: work, assetsPath: join(work, "assets.yaml"), env };
    const sha = "a".repeat(40);
    const parsed = readArgs(
      ["--ref", "task-1", "--base", sha, "--head", sha],
      ["--ref", "--base", "--head"],
      [],
    );
    const once = new Map([
      ["preferences", new Map([["review", new Map([["post_cap_fix_review", "once"]])]])],
    ]);
    assert.notEqual(targetCorrection(once, where, parsed).once, undefined);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

void test("the correction cycle refuses special assets", () => {
  const work = mkdtempSync("/tmp/dispatch-cycle-");
  const assetsPath = join(work, "assets.yaml");
  // A character device reads as empty, so only the descriptor check can refuse it.
  symlinkSync("/dev/null", assetsPath);
  const prior = setRpcNoStdin(true);
  const accepted = {
    assets: new Map(),
    assetsPath,
    row: { role: "reviewer" },
    view: { real: join(work, "ledger.jsonl") },
  };
  const call = {
    args: readArgs([], [], []),
    accepted,
    env: { cwd: work, repoRoot: work, assetsPath, env: {} },
    slot: { base: "a", head: "b", run: "run-1", selection: "sel-1" },
    once: {},
    bound: false,
    now: "2026-03-02T12:00:00+00:00",
  } as unknown as Parameters<typeof correctedCycle>[0];
  try {
    assert.throws(() => correctedCycle(call, { caps: [], rounds: [], repo: "o/r", ref: "beds" }), {
      code: "EINVAL",
    });
  } finally {
    setRpcNoStdin(prior);
    rmSync(work, { recursive: true, force: true });
  }
});
