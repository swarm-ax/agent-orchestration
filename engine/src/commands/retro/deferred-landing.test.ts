import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLandingLane } from "./deferred-landing.ts";

function withBox(run: (box: string) => void): void {
  const box = mkdtempSync(join(tmpdir(), "retro-landing-"));
  try {
    run(box);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

function makeEnv(box: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: box,
    XDG_CONFIG_HOME: join(box, ".config"),
    XDG_STATE_HOME: join(box, ".local/state"),
    LANG: "C.UTF-8",
    GIT_EDITOR: "true",
    ...extra,
  };
}

function initRepo(
  dir: string,
  policyBytes: Uint8Array,
): { base: string; head: string; tree: string } {
  mkdirSync(join(dir, ".agents"), { recursive: true });
  writeFileSync(join(dir, ".agents/orchestration.md"), policyBytes);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
  };
  const g = (args: readonly string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  g(["init", "-q", "-b", "main", "--template="]);
  g(["add", ".agents"]);
  g(["commit", "-qm", "base"]);
  const base = g(["rev-parse", "HEAD"]);
  const tree = g(["rev-parse", `${base}^{tree}`]);
  writeFileSync(join(dir, "a.txt"), "hi\n");
  g(["add", "a.txt"]);
  g(["commit", "-qm", "head"]);
  return { base, head: g(["rev-parse", "HEAD"]), tree };
}

function assertHoldLines(stdout: string): string[] {
  const lines = stdout.trimEnd().split("\n");
  assert.equal(lines.length, 2, `expected 2 lines, got: ${JSON.stringify(lines)}`);
  assert.ok((lines[0] ?? "").startsWith("error: cannot verify the final retro lane ("), lines[0]);
  assert.ok((lines[1] ?? "").startsWith("action: hold landing; "), lines[1]);
  return lines;
}

void test("landing-lane holds exit 3 when base tree object is missing", () => {
  withBox((box) => {
    const repo = join(box, "repo");
    const cfg = join(box, ".config/agent-orchestration");
    mkdirSync(cfg, { recursive: true });
    const { base, head, tree } = initRepo(
      repo,
      Buffer.from("# Policy\n\n- Implement: use subagents\n", "utf8"),
    );
    const treePath = join(repo, ".git/objects", tree.slice(0, 2), tree.slice(2));
    chmodSync(treePath, 0o644);
    rmSync(treePath);

    const res = runLandingLane(
      [
        "--repo",
        "demo",
        "--landing-lane",
        "direct",
        "--repo-dir",
        repo,
        "--base",
        base,
        "--head",
        head,
      ],
      { cwd: box, assetsPath: join(cfg, "assets.yaml"), env: makeEnv(box) },
    );
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 3);
    const lines = assertHoldLines(res.stdout);
    assert.equal(
      lines[1],
      "action: hold landing; fetch the exact live base commit and its tree from the trusted remote",
    );
  });
});

void test("landing-lane holds exit 3 on unreadable --repo-dir and expands ~/", () => {
  withBox((box) => {
    const repo = join(box, "repo");
    const cfg = join(box, ".config/agent-orchestration");
    const plainFile = join(box, "not-a-dir.txt");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(plainFile, "plain\n");
    const { base, head } = initRepo(
      repo,
      Buffer.from("# Policy\n\n- Implement: use subagents\n", "utf8"),
    );
    const assetsPath = join(cfg, "assets.yaml");
    const baseEnv = makeEnv(box);

    for (const [label, rawDir, env] of [
      ["missing dir", join(box, "missing"), baseEnv],
      ["regular file", plainFile, baseEnv],
      ["unexpandable user tilde", "~otheruser/repo", baseEnv],
      ["tilde without HOME", "~/repo", { PATH: baseEnv.PATH ?? "/usr/bin:/bin" }],
    ] as const) {
      const res = runLandingLane(
        [
          "--repo",
          "demo",
          "--landing-lane",
          "direct",
          "--repo-dir",
          rawDir,
          "--base",
          base,
          "--head",
          head,
        ],
        { cwd: box, assetsPath, env },
      );
      assert.equal(res.status, "handled", label);
      assert.equal(res.exitCode, 3, label);
      assertHoldLines(res.stdout);
    }

    const expanded = runLandingLane(
      [
        "--repo",
        "demo",
        "--landing-lane",
        "direct",
        "--repo-dir",
        "~/repo",
        "--base",
        base,
        "--head",
        head,
      ],
      { cwd: box, assetsPath, env: baseEnv },
    );
    assert.equal(expanded.status, "handled");
    assert.equal(expanded.exitCode, 3);
    assert.equal(
      expanded.stdout.trimEnd(),
      "action: hold landing; configure Retro lanes and Retro land in the trusted base, then rerun retro-check --landing-lane",
    );
  });
});

void test("landing-lane holds exit 3 when committed base policy is unreadable", () => {
  withBox((box) => {
    const repo = join(box, "repo");
    const cfg = join(box, ".config/agent-orchestration");
    mkdirSync(cfg, { recursive: true });
    const { base, head } = initRepo(repo, Buffer.from([0xff, 0xfe]));

    const res = runLandingLane(
      [
        "--repo",
        "demo",
        "--landing-lane",
        "direct",
        "--repo-dir",
        repo,
        "--base",
        base,
        "--head",
        head,
      ],
      { cwd: box, assetsPath: join(cfg, "assets.yaml"), env: makeEnv(box) },
    );
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 3);
    const lines = res.stdout.trimEnd().split("\n");
    assert.deepEqual(lines, [
      "error: invalid retro policy in .agents/orchestration.md (unreadable)",
      `action: fix the retro policy and run orch.py policy --check --repo ${repo}`,
    ]);
  });
});
