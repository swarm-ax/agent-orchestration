import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { hermeticGitEnv, initHermeticGit } from "../../../tooling/git-hermetic.fixture.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

export function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: hermeticGitEnv({ ...process.env, ...GIT_ENV }),
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

interface RepoFixture {
  readonly dir: string;
  readonly repo: string;
  readonly assets: string;
  readonly base: string;
  readonly head: string;
  readonly env: Readonly<Record<string, string>>;
}

export function makeRepoFixture(policyMd?: string): RepoFixture {
  const dir = mkdtempSync(join(tmpdir(), "p9b-proc-"));
  const home = join(dir, "home");
  const repo = join(dir, "checkout");
  const bare = join(dir, "origin.git");
  const state = join(dir, "state");
  for (const d of [home, repo, bare, state]) mkdirSync(d, { recursive: true });
  initHermeticGit(bare, { args: ["--bare", "-b", "main"], env: { ...process.env, ...GIT_ENV } });
  initHermeticGit(repo, { args: ["-b", "main"], env: { ...process.env, ...GIT_ENV } });
  // Preserve empty hooks/ and info/ dirs omitted by --template= for callers installing local hooks/attributes.
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "hello\n");
  if (policyMd !== undefined) writeFileSync(join(repo, "AGENTS.md"), policyMd);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["remote", "add", "origin", "https://github.com/org/demo.git"]);
  git(repo, ["push", bare, "HEAD:refs/heads/main"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", base]);
  git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  git(repo, ["checkout", "-b", "feat"]);
  writeFileSync(join(repo, "feat.txt"), "feature change\n");
  git(repo, ["add", "feat.txt"]);
  git(repo, ["commit", "-m", "feat"]);
  const head = git(repo, ["rev-parse", "HEAD"]);
  const assets = join(state, "assets.yaml");
  writeFileSync(assets, "preferences:\n  review:\n    cross_family_high_risk: false\n");
  const env: Record<string, string> = {
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    PYTHONDONTWRITEBYTECODE: "1",
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AO_HOST_ID: "host-p9b-diff",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  return { dir, repo, assets, base, head, env };
}

export function runPy(
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
): { exitCode: number; stdout: string; stderr: string } {
  const res = spawnSync("python3", [ORCH, "land-check", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, AO_ENGINE: "python" },
  });
  return { exitCode: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

export function appendRow(ledger: string, row: Record<string, unknown>): void {
  writeFileSync(ledger, JSON.stringify(row) + "\n", { flag: "a" });
}

export function cleanRow(
  ref: string,
  base: string,
  head: string,
  runId: string,
): Record<string, unknown> {
  return {
    event: "review-round",
    repo: "demo",
    ref,
    base,
    head,
    result: "clean",
    dirty: false,
    run_id: runId,
    evidence: ["diff-ok"],
    ts: "2026-12-25T10:00:00Z",
  };
}

export function makeAdapter(path: string, body: string): string {
  writeFileSync(
    path,
    `#!/usr/bin/env python3\nimport json, os, sys\nreq = json.load(sys.stdin)\n${body}\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

export function github(
  fx: Pick<RepoFixture, "base" | "head" | "env"> & { calls: string; bin: string },
  invalidLink = false,
  empty = false,
): Record<string, string> {
  const { base, head, calls, bin } = fx;
  const pull = {
    number: 7,
    state: "open",
    draft: false,
    head: { sha: head },
    base: { ref: "main", sha: base, repo: { full_name: "org/demo" } },
  };
  const branch = { ref: "refs/heads/main", object: { type: "commit", sha: base } };
  const links = {
    data: {
      repository: {
        pullRequest: {
          headRefOid: head,
          baseRefName: "main",
          closingIssuesReferences: {
            nodes: empty
              ? []
              : [
                  { number: 42, repository: { nameWithOwner: "org/demo" } },
                  ...(invalidLink
                    ? [{ number: "ABC-7", repository: { nameWithOwner: "o/r" } }]
                    : []),
                ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  };
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
case "$*" in
*/pulls/*) echo pull >> '${calls}'; echo '${JSON.stringify(pull)}';;
*/git/ref/*) echo branch >> '${calls}'; echo '${JSON.stringify(branch)}';;
*closingIssuesReferences*) echo links >> '${calls}'; echo '${JSON.stringify(links)}';;
*) echo unexpected >> '${calls}'; exit 1;;
esac
`,
    { mode: 0o755 },
  );
  return { ...fx.env, PATH: bin + ":" + process.env.PATH };
}
