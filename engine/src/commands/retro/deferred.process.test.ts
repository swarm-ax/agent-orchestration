import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runRetroUpstream } from "./entry.ts";

const ORACLE = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");

function withBox(run: (box: string) => void): void {
  const box = mkdtempSync(join(tmpdir(), "retro-deferred-"));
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
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
    ...extra,
  };
}

function py(cwd: string, argv: string[], env: Record<string, string>) {
  const done = spawnSync("python3", [ORACLE, "retro-check", ...argv], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 15_000,
  });
  return { exitCode: done.status, stdout: done.stdout, stderr: done.stderr };
}

function gitRepo(dir: string, policyText?: string): { base: string; head: string } {
  mkdirSync(join(dir, ".agents"), { recursive: true });
  writeFileSync(
    join(dir, ".agents/orchestration.md"),
    policyText ?? "# Policy\n\n- Implement: use subagents\n",
  );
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
  const g = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main", "--template=");
  g("add", ".agents");
  g("commit", "-qm", "base");
  const base = g("rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "hi\n");
  g("add", "a.txt");
  g("commit", "-qm", "head");
  return { base, head: g("rev-parse", "HEAD") };
}

void test("live retro report matches Python and defers on stale, exempt, or steering env", () => {
  withBox((box) => {
    const cfg = join(box, ".config/agent-orchestration");
    const work = join(box, "work");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(work, { recursive: true });
    const assetsPath = join(cfg, "assets.yaml");
    const ledger = join(cfg, "ledger.jsonl");
    const liveTs = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(
      ledger,
      JSON.stringify({ ts: liveTs, event: "retro", phase: "start", claim: "c1", repo: "demo" }) +
        "\n",
    );
    const env = makeEnv(box);
    const argv = ["--repo", "demo"];
    const ts = runRetroUpstream("retro-check", argv, { cwd: work, assetsPath, env });
    assert.equal(ts.status, "handled");
    assert.deepEqual(
      { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
      py(work, argv, env),
    );
    assert.equal(
      runRetroUpstream("retro-check", argv, {
        cwd: work,
        assetsPath,
        env: makeEnv(box, { GIT_DIR: "/nonexistent" }),
      }).status,
      "defer",
    );

    // dispatch-exempt row defers
    writeFileSync(
      ledger,
      JSON.stringify({ ts: liveTs, event: "retro", phase: "start", claim: "c1", repo: "demo" }) +
        "\n" +
        JSON.stringify({ ts: liveTs, event: "dispatch-exempt", repo: "demo", ref: "9" }) +
        "\n",
    );
    assert.equal(
      runRetroUpstream("retro-check", argv, { cwd: work, assetsPath, env }).status,
      "defer",
    );

    // stale start (> 6h ago) defers
    const staleTs = `${new Date(Date.now() - 7 * 3_600_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(
      ledger,
      JSON.stringify({ ts: staleTs, event: "retro", phase: "start", claim: "c1", repo: "demo" }) +
        "\n",
    );
    assert.equal(
      runRetroUpstream("retro-check", argv, { cwd: work, assetsPath, env }).status,
      "defer",
    );
  });
});

void test("landing-lane matches Python when policy lacks Retro lanes or SHAs are HEAD, defers with Retro lanes", () => {
  withBox((box) => {
    const cfg = join(box, ".config/agent-orchestration");
    const work = join(box, "work");
    mkdirSync(cfg, { recursive: true });
    const assetsPath = join(cfg, "assets.yaml");
    const { base, head } = gitRepo(work);
    const env = makeEnv(box);

    for (const argv of [
      ["--repo", "demo", "--landing-lane", "reviewed-pr", "--base", base, "--head", head],
      ["--repo", "demo", "--landing-lane", "reviewed-pr", "--base", "HEAD", "--head", "HEAD"],
    ]) {
      const ts = runRetroUpstream("retro-check", argv, { cwd: work, assetsPath, env });
      assert.equal(ts.status, "handled");
      assert.deepEqual(
        { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
        py(work, argv, env),
      );
    }

    const withLanes = join(box, "with-lanes");
    const lanes = gitRepo(withLanes, '- Retro lanes: {"default": "direct"}\n- Retro land: true\n');
    const deferred = runRetroUpstream(
      "retro-check",
      [
        "--repo",
        "demo",
        "--landing-lane",
        "reviewed-pr",
        "--base",
        lanes.base,
        "--head",
        lanes.head,
      ],
      { cwd: withLanes, assetsPath, env },
    );
    assert.equal(deferred.status, "defer");
  });
});

void test("dispatch release matches Python when missing and defers with zero writes when present", () => {
  withBox((box) => {
    const cfg = join(box, ".config/agent-orchestration");
    const work = join(box, "work");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(work, { recursive: true });
    const assetsPath = join(cfg, "assets.yaml");
    const ledger = join(cfg, "ledger.jsonl");
    const tsNow = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(
      ledger,
      JSON.stringify({
        ts: tsNow,
        event: "dispatch",
        repo: "demo",
        ref: "12",
        claim: "other-claim",
        reservation_state: "reserved",
        expires_at: `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}+00:00`,
      }) + "\n",
    );
    const env = makeEnv(box);
    const missArgv = ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"];
    const ts = runRetroUpstream("retro-check", missArgv, { cwd: work, assetsPath, env });
    assert.equal(ts.status, "handled");
    assert.deepEqual(
      { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
      py(work, missArgv, env),
    );

    // Matching reservation must defer without writing a lock file
    const cfg2 = join(box, "cfg2");
    mkdirSync(cfg2, { recursive: true });
    writeFileSync(
      join(cfg2, "ledger.jsonl"),
      JSON.stringify({
        ts: tsNow,
        event: "dispatch",
        repo: "demo",
        ref: "12",
        claim: "c-1",
        reservation_state: "reserved",
        expires_at: `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}+00:00`,
      }) + "\n",
    );
    const hit = runRetroUpstream("retro-check", missArgv, {
      cwd: work,
      assetsPath: join(cfg2, "assets.yaml"),
      env,
    });
    assert.equal(hit.status, "defer");
    assert.deepEqual(readdirSync(cfg2), ["ledger.jsonl"]);
  });
});
