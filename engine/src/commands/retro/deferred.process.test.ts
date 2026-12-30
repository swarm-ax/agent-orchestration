import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { waitForClose } from "../../../tooling/test-child.ts";
import { runRetroUpstream } from "./entry.ts";
import { assertRefused } from "./harness.process.test.ts";

const ORACLE = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const CLI = join(import.meta.dirname, "../../cli.ts");

const parseState = (line: string | undefined): string | undefined =>
  (JSON.parse(line ?? "{}") as { reservation_state?: string }).reservation_state;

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

function runCli(cwd: string, argv: string[], env: Record<string, string>, command = "retro-check") {
  const done = spawnSync(process.execPath, [CLI, command, ...argv], {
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

void test("retro refuses unsafe locks and corrupt input with Python disabled", () => {
  withBox((box) => {
    const cfg = join(box, ".config/agent-orchestration");
    mkdirSync(cfg, { recursive: true });
    const assetsPath = join(cfg, "assets.yaml");
    const ledger = join(cfg, "ledger.jsonl");
    const lock = ledger + ".retro.lock.sqlite";
    const env = makeEnv(box, {
      AO_ENGINE: "ts",
      AO_ALLOW_PYTHON: "0",
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
    });
    const check = (argv: string[], error: string, command?: string): void => {
      const before = readdirSync(cfg).sort();
      const outcome = runCli(box, argv, env, command);
      assert.equal(outcome.exitCode, 1, JSON.stringify(outcome));
      assert.ok(outcome.stdout.split("\n").includes(error), JSON.stringify(outcome));
      assert.ok(outcome.stdout.split("\n").some((line) => line.startsWith("action: ")));
      assert.deepEqual(readdirSync(cfg).sort(), before);
    };
    writeFileSync(lock, "", { mode: 0o644 });
    check(
      ["--repo", "demo", "--upstream", "https://github.com/test/demo/issues/1", "--claim", "c"],
      "error: unsafe or unreadable retro lock",
    );
    rmSync(lock);
    writeFileSync(ledger, '{"v":NaN}\n');
    check(
      ["--repo", "demo", "--dispatch", "12", "--release"],
      "error: unsupported ledger JSON value",
    );
    assert.equal(readFileSync(ledger, "utf8"), '{"v":NaN}\n');
    check(["--event", "retro", "--repo", "demo"], "error: retro without --phase or --claim", "log");
  });
});

void test("live retro report matches Python and defers on stale starts or steering env", () => {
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

    // dispatch-exempt row is counted natively in the live retro report
    writeFileSync(
      ledger,
      JSON.stringify({ ts: liveTs, event: "retro", phase: "start", claim: "c1", repo: "demo" }) +
        "\n" +
        JSON.stringify({ ts: liveTs, event: "dispatch-exempt", repo: "demo", ref: "9" }) +
        "\n",
    );
    const exemptRes = runRetroUpstream("retro-check", argv, { cwd: work, assetsPath, env });
    assert.equal(exemptRes.status, "handled");
    assert.deepEqual(
      { exitCode: exemptRes.exitCode, stdout: exemptRes.stdout, stderr: exemptRes.stderr },
      py(work, argv, env),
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

void test("landing-lane matches Python when policy lacks Retro lanes, has SHAs as HEAD, or configures Retro lanes", () => {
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

    const cases: readonly (readonly [string, string, string])[] = [
      [
        "direct-literal-command",
        '- Retro lanes: {"default": "direct"}\n- Retro land: true\n',
        "direct",
      ],
      [
        "direct-required-checks",
        '- Retro lanes: {"default": "direct"}\n- Retro land: required-checks\n',
        "direct",
      ],
      [
        "escalates-to-requested-lane",
        '- Retro lanes: {"default": "direct"}\n- Retro land: required-checks\n',
        "reviewed-pr",
      ],
      [
        "high-risk-promotes-direct-to-reviewed-pr",
        '- Retro lanes: {"default": "direct"}\n- Retro land: true\n- High risk: note.txt\n',
        "direct",
      ],
      [
        "owner-decision-holds-landing",
        '- Retro lanes: {"default": "owner-decision"}\n- Retro land: true\n',
        "direct",
      ],
      [
        "invalid-retro-lanes",
        '- Retro lanes: {"default": "invalid"}\n- Retro land: true\n',
        "direct",
      ],
      ["missing-retro-land", '- Retro lanes: {"default": "direct"}\n', "direct"],
    ];

    for (const [name, policy, requested] of cases) {
      const repoDir = join(box, name);
      const repo = gitRepo(repoDir, policy);
      const argv = [
        "--repo",
        "demo",
        "--landing-lane",
        requested,
        "--base",
        repo.base,
        "--head",
        repo.head,
      ];
      const ts = runRetroUpstream("retro-check", argv, { cwd: repoDir, assetsPath, env });
      assert.equal(ts.status, "handled", name);
      assert.deepEqual(
        { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
        py(repoDir, argv, env),
        name,
      );
    }
  });
});

void test("landing-lane respects preferences.retro.default_lane and rejects invalid values", () => {
  withBox((box) => {
    const cfg = join(box, ".config/agent-orchestration");
    const work = join(box, "work");
    mkdirSync(cfg, { recursive: true });
    const assetsPath = join(cfg, "assets.yaml");
    const repo = gitRepo(
      work,
      '- Retro lanes: {"other/**": "owner-decision"}\n- Retro land: true\n',
    );
    const env = makeEnv(box);
    const argv = [
      "--repo",
      "demo",
      "--landing-lane",
      "direct",
      "--base",
      repo.base,
      "--head",
      repo.head,
    ];

    writeFileSync(assetsPath, "preferences:\n  retro:\n    default_lane: direct\n");
    const direct = runRetroUpstream("retro-check", argv, { cwd: work, assetsPath, env });
    assert.equal(direct.status, "handled");
    assert.deepEqual(
      { exitCode: direct.exitCode, stdout: direct.stdout, stderr: direct.stderr },
      py(work, argv, env),
    );

    writeFileSync(assetsPath, "preferences:\n  retro:\n    default_lane: bogus\n");
    const bad = runRetroUpstream("retro-check", argv, { cwd: work, assetsPath, env });
    assert.equal(bad.status, "handled");
    assert.deepEqual(
      { exitCode: bad.exitCode, stdout: bad.stdout, stderr: bad.stderr },
      py(work, argv, env),
    );
  });
});

void test("r1 differential parity regressions for F1-F8 against orch.py", () => {
  withBox((box) => {
    const cfg = join(box, ".config/agent-orchestration");
    mkdirSync(cfg, { recursive: true });
    const assetsPath = join(cfg, "assets.yaml");
    const env = makeEnv(box);

    const makeRepoWithFile = (
      name: string,
      policy: string,
      relPath: string,
      assets?: string,
    ): { dir: string; base: string; head: string } => {
      const dir = join(box, name);
      mkdirSync(join(dir, ".agents"), { recursive: true });
      writeFileSync(join(dir, ".agents/orchestration.md"), policy);
      const gitEnv = {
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
        execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trim();
      g("init", "-q", "-b", "main", "--template=");
      g("add", ".agents");
      g("commit", "-qm", "base");
      const base = g("rev-parse", "HEAD");
      const full = join(dir, relPath);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, "change\n");
      g("add", relPath);
      g("commit", "-qm", "head");
      if (assets !== undefined) writeFileSync(assetsPath, assets);
      else rmSync(assetsPath, { force: true });
      return { dir, base, head: g("rev-parse", "HEAD") };
    };

    const scenarios: {
      name: string;
      policy: string;
      file: string;
      requested?: string;
      assets?: string;
      expectedExit?: number;
    }[] = [
      {
        name: "F1: lower-tier glob overrides reviewed-pr default",
        policy:
          '- Retro lanes: {"default": "reviewed-pr", "docs/**": "direct"}\n- Retro land: true\n',
        file: "docs/a.md",
        requested: "direct",
        expectedExit: 0,
      },
      {
        name: "F2: invalid High risk free text holds with exit 3",
        policy:
          '- Retro lanes: {"default": "direct"}\n- Retro land: true\n- High risk: auth code, payments\n',
        file: "docs/a.md",
        requested: "direct",
        expectedExit: 3,
      },
      {
        name: "F2: invalid High risk leading slash holds with exit 3",
        policy:
          '- Retro lanes: {"default": "direct"}\n- Retro land: true\n- High risk: /src/auth/**\n',
        file: "docs/a.md",
        requested: "direct",
        expectedExit: 3,
      },
      {
        name: "F2: invalid High risk braces holds with exit 3",
        policy:
          '- Retro lanes: {"default": "direct"}\n- Retro land: true\n- High risk: src/{auth,pay}/**\n',
        file: "docs/a.md",
        requested: "direct",
        expectedExit: 3,
      },
      {
        name: "F3: unrelated unknown policy key does not block landing-lane",
        policy: '- Unknown-key: foo\n- Retro lanes: {"default": "direct"}\n- Retro land: true\n',
        file: "docs/a.md",
        requested: "direct",
        expectedExit: 0,
      },
      {
        name: "F3: unrelated invalid Repo-name does not block landing-lane",
        policy:
          '- Repo-name: invalid name!\n- Retro lanes: {"default": "direct"}\n- Retro land: true\n',
        file: "docs/a.md",
        requested: "direct",
        expectedExit: 0,
      },
      {
        name: "F4: character class glob src/[ab]/** accepted",
        policy:
          '- Retro lanes: {"default": "reviewed-pr", "src/[ab]/**": "direct"}\n- Retro land: true\n',
        file: "src/a/x.ts",
        requested: "direct",
        expectedExit: 0,
      },
      {
        name: "F4: leading ./ glob accepted",
        policy:
          '- Retro lanes: {"default": "reviewed-pr", "./src/**": "direct"}\n- Retro land: true\n',
        file: "src/x.ts",
        requested: "direct",
        expectedExit: 0,
      },
      {
        name: "F5: invalid preferences.retro.default_lane ignored when policy defines default",
        policy: '- Retro lanes: {"default": "direct"}\n- Retro land: true\n',
        file: "docs/a.md",
        requested: "direct",
        assets: "preferences:\n  retro:\n    default_lane: bogus\n",
        expectedExit: 0,
      },
      {
        name: "F5: preferences.retro: null defaults to reviewed-pr",
        policy: '- Retro lanes: {"other/**": "owner-decision"}\n- Retro land: true\n',
        file: "docs/a.md",
        requested: "direct",
        assets: "preferences:\n  retro: null\n",
        expectedExit: 0,
      },
      {
        name: "F6: invalid Retro lanes with missing Retro land reports invalid policy",
        policy: '- Retro lanes: {"default": "bogus"}\n',
        file: "docs/a.md",
        requested: "direct",
        expectedExit: 3,
      },
      {
        name: "F7: invalid auto_activating_exclude does not suppress .github/**",
        policy:
          '- Retro lanes: {"default": "direct"}\n- Retro land: true\n' +
          "- High risk: class:auto-activating\n" +
          '- Review-options: {"auto_activating_exclude": ["./.github/**", ".github/**"]}\n',
        file: ".github/workflows/ci.yml",
        requested: "direct",
        expectedExit: 0,
      },
      {
        name: "F8: semicolon in lane glob rejected",
        policy: '- Retro lanes: {"a;b": "direct"}\n- Retro land: true\n',
        file: "docs/a.md",
        requested: "direct",
        expectedExit: 3,
      },
      {
        name: "R2-1: semicolon inside [...] High risk glob matches src/a/x.ts",
        policy:
          '- Retro lanes: {"default": "direct"}\n- Retro land: true\n- High risk: src/[a;b]/**\n',
        file: "src/a/x.ts",
        requested: "direct",
        expectedExit: 0,
      },
      {
        name: "R2-1: semicolon inside (...) High risk glob matches src/(a;b)/x",
        policy:
          '- Retro lanes: {"default": "direct"}\n- Retro land: true\n- High risk: src/(a;b)/**\n',
        file: "src/(a;b)/x",
        requested: "direct",
        expectedExit: 0,
      },
      {
        name: "R2-1: semicolon inside (...) High risk glob does not match b)/x",
        policy:
          '- Retro lanes: {"default": "direct"}\n- Retro land: true\n- High risk: src/(a;b)/**\n',
        file: "b)/x",
        requested: "direct",
        expectedExit: 0,
      },
      {
        name: "R2-2: unknown key alongside auto_activating_exclude is ignored",
        policy:
          '- Retro lanes: {"default": "direct"}\n- Retro land: true\n' +
          "- High risk: class:auto-activating\n" +
          '- Review-options: {"auto_activating_exclude": [".github/**"], "future_unknown_opt": "bogus"}\n',
        file: ".github/workflows/ci.yml",
        requested: "direct",
        expectedExit: 0,
      },
    ];

    for (const [idx, s] of scenarios.entries()) {
      const repo = makeRepoWithFile(`r1-${idx}`, s.policy, s.file, s.assets);
      const argv = [
        "--repo",
        "demo",
        "--landing-lane",
        s.requested ?? "reviewed-pr",
        "--base",
        repo.base,
        "--head",
        repo.head,
      ];
      const ts = runRetroUpstream("retro-check", argv, { cwd: repo.dir, assetsPath, env });
      const oracle = py(repo.dir, argv, env);
      assert.equal(ts.status, "handled", s.name);
      if (s.expectedExit !== undefined) assert.equal(ts.exitCode, s.expectedExit, s.name);
      assert.deepEqual(
        { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
        oracle,
        s.name,
      );
    }

    // R2-2: invalid other known Review-options key alongside auto_activating_exclude defers to Python.
    for (const [idx, badKey] of ["post_cap_fix_review", "cross_family_high_risk"].entries()) {
      const repo = makeRepoWithFile(
        `r2-2-${idx}`,
        '- Retro lanes: {"default": "direct"}\n- Retro land: true\n' +
          "- High risk: class:auto-activating\n" +
          `- Review-options: {"auto_activating_exclude": [".github/**"], "${badKey}": "bogus"}\n`,
        ".github/workflows/ci.yml",
      );
      const argv = [
        "--repo",
        "demo",
        "--landing-lane",
        "direct",
        "--base",
        repo.base,
        "--head",
        repo.head,
      ];
      const ts = runRetroUpstream("retro-check", argv, { cwd: repo.dir, assetsPath, env });
      const oracle = py(repo.dir, argv, env);
      assertRefused(ts, `R2-2: ${badKey}`);
      assert.equal(oracle.exitCode, 0, `R2-2 oracle exit: ${badKey}`);
      assert.ok(oracle.stdout.includes("lane reviewed-pr"), `R2-2 oracle lane: ${badKey}`);
    }

    // F5: merge-base is resolved before validating preferences.retro.default_lane.
    const orphan = join(box, "r1-orphan");
    mkdirSync(join(orphan, ".agents"), { recursive: true });
    writeFileSync(
      join(orphan, ".agents/orchestration.md"),
      '- Retro lanes: {"other/**": "owner-decision"}\n- Retro land: true\n',
    );
    const gitEnv = {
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
    const og = (...args: string[]) =>
      execFileSync("git", args, { cwd: orphan, env: gitEnv, encoding: "utf8" }).trim();
    og("init", "-q", "-b", "main", "--template=");
    og("add", ".agents");
    og("commit", "-qm", "base");
    const base = og("rev-parse", "HEAD");
    og("checkout", "-q", "--orphan", "other");
    writeFileSync(join(orphan, "b.txt"), "hi\n");
    og("add", "b.txt");
    og("commit", "-qm", "other");
    const head = og("rev-parse", "HEAD");
    writeFileSync(assetsPath, "preferences:\n  retro:\n    default_lane: bogus\n");
    const orphanArgv = [
      "--repo",
      "demo",
      "--landing-lane",
      "direct",
      "--base",
      base,
      "--head",
      head,
    ];
    const orphanTs = runRetroUpstream("retro-check", orphanArgv, {
      cwd: orphan,
      assetsPath,
      env,
    });
    assert.equal(orphanTs.status, "handled", "F5: orphan merge-base");
    assert.deepEqual(
      { exitCode: orphanTs.exitCode, stdout: orphanTs.stdout, stderr: orphanTs.stderr },
      py(orphan, orphanArgv, env),
      "F5: merge-base checked before default_lane",
    );
  });
});

void test("dispatch release matches missing claims, releases once and checks layout before locking", () => {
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

    // Matching reservation is released natively (writes a released row under lock)
    const cfg2 = join(box, "cfg2");
    mkdirSync(cfg2, { recursive: true });
    const stateDir = join(box, ".local/state/agent-orchestration");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "host-id"), "0123456789abcdef0123456789abcdef\n", { mode: 0o600 });
    const ledger2 = join(cfg2, "ledger.jsonl");
    const exp = `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(
      ledger2,
      JSON.stringify({
        ts: tsNow,
        event: "dispatch",
        repo: "demo",
        ref: "12",
        claim: "c-1",
        reservation_state: "reserved",
        expires_at: exp,
      }) + "\n",
    );
    const hit = runRetroUpstream("retro-check", missArgv, {
      cwd: work,
      assetsPath: join(cfg2, "assets.yaml"),
      env,
      skillVersion: "0.0.0",
    });
    assert.equal(hit.status, "handled");
    assert.equal(hit.exitCode, 0);
    assert.equal(hit.stdout, "ok: released dispatch reservation for 12\n");
    const lines = readFileSync(ledger2, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.equal(parseState(lines[1]), "released");

    // Releasing an already-released reservation is idempotent (no new write)
    const again = runRetroUpstream("retro-check", missArgv, {
      cwd: work,
      assetsPath: join(cfg2, "assets.yaml"),
      env,
      skillVersion: "0.0.0",
    });
    assert.equal(again.status, "handled");
    assert.equal(again.exitCode, 0);
    assert.equal(again.stdout, "ok: released dispatch reservation for 12\n");
    assert.equal(readFileSync(ledger2, "utf8").trim().split("\n").length, 2);

    // Releasing an expired reservation reports already expired with no new write
    const cfg3 = join(box, "cfg3");
    mkdirSync(cfg3, { recursive: true });
    const ledger3 = join(cfg3, "ledger.jsonl");
    const pastExp = `${new Date(Date.now() - 30_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(
      ledger3,
      JSON.stringify({
        ts: tsNow,
        event: "dispatch",
        repo: "demo",
        ref: "12",
        claim: "c-1",
        reservation_state: "reserved",
        expires_at: pastExp,
      }) + "\n",
    );
    const expRes = runRetroUpstream("retro-check", missArgv, {
      cwd: work,
      assetsPath: join(cfg3, "assets.yaml"),
      env,
      skillVersion: "0.0.0",
    });
    assert.equal(expRes.status, "handled");
    assert.equal(expRes.exitCode, 0);
    assert.equal(expRes.stdout, "ok: dispatch reservation for 12 already expired\n");
    assert.equal(readFileSync(ledger3, "utf8").trim().split("\n").length, 1);

    // A deferring ledger config (split layout) defers instead of failing permanently with exit 1
    const cfg4 = join(box, "cfg4");
    mkdirSync(cfg4, { recursive: true });
    const assets4 = join(cfg4, "assets.yaml");
    writeFileSync(assets4, "preferences:\n  ledger:\n    layout: split\n");
    const ledger4 = join(cfg4, "ledger.jsonl");
    writeFileSync(
      ledger4,
      JSON.stringify({
        ts: tsNow,
        event: "dispatch",
        repo: "demo",
        ref: "12",
        claim: "c-1",
        reservation_state: "reserved",
        expires_at: exp,
      }) + "\n",
    );
    const splitRes = runRetroUpstream("retro-check", missArgv, {
      cwd: work,
      assetsPath: assets4,
      env: { ...env, AGENT_ORCHESTRATION_ASSETS: assets4 },
      skillVersion: "0.0.0",
    });
    assert.equal(splitRes.status, "defer");
    assert.deepEqual(readdirSync(cfg4).sort(), ["assets.yaml", "ledger.jsonl"]);
    assert.equal(readFileSync(ledger4, "utf8").trim().split("\n").length, 1);
  });
});

void test("F2: landing-lane does not lazy-fetch missing blobs in a partial clone", () => {
  withBox((box) => {
    const origin = join(box, "origin.git");
    const seed = join(box, "seed");
    const partial = join(box, "partial");
    const cfg = join(box, ".config/agent-orchestration");
    mkdirSync(seed, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const gitEnv = {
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
    const g = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
    g(box, "init", "--bare", "-q", "-b", "main", origin);
    const { base, head } = gitRepo(seed);
    g(seed, "remote", "add", "origin", origin);
    g(seed, "push", "-q", "origin", "main");
    // Enable uploadpack.allowFilter on the bare origin so --filter=blob:none works locally.
    g(origin, "config", "uploadpack.allowFilter", "true");
    g(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    g(box, "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${origin}`, partial);
    const packDir = join(partial, ".git/objects/pack");
    const beforePacks = readdirSync(packDir).sort();
    const res = runRetroUpstream(
      "retro-check",
      ["--repo", "demo", "--landing-lane", "reviewed-pr", "--base", base, "--head", head],
      { cwd: partial, assetsPath: join(cfg, "assets.yaml"), env: makeEnv(box) },
    );
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 3);
    assert.ok(res.stdout.includes("error: cannot verify the final retro lane ("), res.stdout);
    assert.ok(res.stdout.includes("action: hold landing; "), res.stdout);
    assert.deepEqual(readdirSync(packDir).sort(), beforePacks);
  });
});

void test("F3: rollup, usage, and order segments defer for rows 1 and 4", () => {
  withBox((box) => {
    const work = join(box, "work");
    mkdirSync(work, { recursive: true });
    const liveTs = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
    const env = makeEnv(box);
    for (const seg of [
      "ledger.jsonl.rollup",
      "ledger.jsonl.rollup-0000000000000001",
      "ledger.jsonl.usage.jsonl",
      "ledger.jsonl.order",
    ]) {
      const cfg = join(box, `cfg-${seg}`);
      mkdirSync(cfg, { recursive: true });
      writeFileSync(
        join(cfg, "ledger.jsonl"),
        JSON.stringify({ ts: liveTs, event: "retro", phase: "start", claim: "c1", repo: "demo" }) +
          "\n",
      );
      writeFileSync(join(cfg, seg), "");
      const assetsPath = join(cfg, "assets.yaml");
      assert.equal(
        runRetroUpstream("retro-check", ["--repo", "demo"], { cwd: work, assetsPath, env }).status,
        "defer",
        `row 1 must defer with ${seg}`,
      );
      assert.equal(
        runRetroUpstream(
          "retro-check",
          ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"],
          { cwd: work, assetsPath, env },
        ).status,
        "defer",
        `row 4 must defer with ${seg}`,
      );
    }
  });
});

void test("F4: reservation appearing while waiting for lock defers instead of restore access", async () => {
  const { spawn } = await import("node:child_process");
  const box = mkdtempSync(join(tmpdir(), "retro-deferred-f4-"));
  try {
    const cfg = join(box, ".config/agent-orchestration");
    const work = join(box, "work");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(work, { recursive: true });
    const ledger = join(cfg, "ledger.jsonl");
    const lockDb = ledger + ".retro.lock.sqlite";
    const tsNow = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
    const exp = `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(ledger, "");
    const row = JSON.stringify({
      ts: tsNow,
      event: "dispatch",
      repo: "demo",
      ref: "12",
      claim: "c-1",
      reservation_state: "reserved",
      expires_at: exp,
    });
    const holder = spawn(
      "python3",
      [
        "-c",
        `import os, sqlite3, sys, time
os.umask(0o077)
c = sqlite3.connect(sys.argv[1], isolation_level=None)
c.execute("BEGIN IMMEDIATE")
sys.stdout.write("LOCKED\\n")
sys.stdout.flush()
time.sleep(0.25)
with open(sys.argv[2], "a", encoding="utf-8") as f:
    f.write(sys.argv[3] + "\\n")
c.execute("COMMIT")
c.close()
`,
        lockDb,
        ledger,
        row,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let res: ReturnType<typeof runRetroUpstream>;
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once("data", () => resolve());
        holder.once("error", reject);
        holder.once("exit", (code) => reject(new Error(`holder exited early: ${code}`)));
      });
      const stateDir = join(box, ".local/state/agent-orchestration");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "host-id"), "0123456789abcdef0123456789abcdef\n", {
        mode: 0o600,
      });
      res = runRetroUpstream(
        "retro-check",
        ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"],
        {
          cwd: work,
          assetsPath: join(cfg, "assets.yaml"),
          env: makeEnv(box),
          skillVersion: "0.0.0",
        },
      );
      await waitForClose(holder);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill();
      await waitForClose(holder);
    }
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, "ok: released dispatch reservation for 12\n");
    const written = readFileSync(ledger, "utf8").trim().split("\n");
    assert.equal(written.length, 2);
    assert.equal(parseState(written[1]), "released");
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("F4 (r2): rotated ledger segment appearing while waiting for lock is refused", async () => {
  const { spawn } = await import("node:child_process");
  const box = mkdtempSync(join(tmpdir(), "retro-deferred-f4-rot-"));
  try {
    const cfg = join(box, ".config/agent-orchestration");
    const work = join(box, "work");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(work, { recursive: true });
    const ledger = join(cfg, "ledger.jsonl");
    const lockDb = ledger + ".retro.lock.sqlite";
    const archive = join(cfg, "ledger.jsonl.archive-0000000000000001");
    const tsNow = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(ledger, "");
    const unrelatedRow = JSON.stringify({ ts: tsNow, event: "note", repo: "demo", text: "hi" });
    const holder = spawn(
      "python3",
      [
        "-c",
        `import os, sqlite3, sys, time
os.umask(0o077)
c = sqlite3.connect(sys.argv[1], isolation_level=None)
c.execute("BEGIN IMMEDIATE")
sys.stdout.write("LOCKED\\n")
sys.stdout.flush()
time.sleep(0.25)
with open(sys.argv[2], "w", encoding="utf-8") as f:
    f.write(sys.argv[3] + "\\n")
c.execute("COMMIT")
c.close()
`,
        lockDb,
        archive,
        unrelatedRow,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let res: ReturnType<typeof runRetroUpstream>;
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once("data", () => resolve());
        holder.once("error", reject);
        holder.once("exit", (code) => reject(new Error(`holder exited early: ${code}`)));
      });
      res = runRetroUpstream(
        "retro-check",
        ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"],
        { cwd: work, assetsPath: join(cfg, "assets.yaml"), env: makeEnv(box) },
      );
      await waitForClose(holder);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill();
      await waitForClose(holder);
    }
    assertRefused(res);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("F6 (r2): malformed flow YAML and invalid UTF-8 assets are refused with zero writes", () => {
  withBox((box) => {
    const cfg = join(box, ".config/agent-orchestration");
    const work = join(box, "work");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(work, { recursive: true });
    const ledger = join(cfg, "ledger.jsonl");
    const assetsPath = join(cfg, "assets.yaml");
    const env = makeEnv(box);
    const liveTs = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(
      ledger,
      JSON.stringify({ ts: liveTs, event: "retro", phase: "start", claim: "c1", repo: "demo" }) +
        "\n",
    );

    const cases: { name: string; content: string | Buffer }[] = [
      { name: "unclosed flow mapping with retro", content: "preferences: [retro: true\n" },
      {
        name: "F6a: apostrophe followed by unterminated single quote",
        content: "label: Bob's note\nother: 'unterminated\n",
      },
      { name: "invalid UTF-8 bytes", content: Buffer.from([0x76, 0x3a, 0x20, 0xff, 0x0a]) },
    ];
    for (const c of cases) {
      writeFileSync(assetsPath, c.content);
      const before = readdirSync(cfg).sort();
      const row1 = runRetroUpstream("retro-check", ["--repo", "demo"], {
        cwd: work,
        assetsPath,
        env,
      });
      assertRefused(row1, `row 1 must refuse for ${c.name}`);
      assert.deepEqual(readdirSync(cfg).sort(), before, `row 1 must not write for ${c.name}`);

      const row4 = runRetroUpstream(
        "retro-check",
        ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"],
        { cwd: work, assetsPath, env },
      );
      assertRefused(row4, `row 4 must refuse for ${c.name}`);
      assert.deepEqual(readdirSync(cfg).sort(), before, `row 4 must not write for ${c.name}`);
    }

    // Valid apostrophe and comment mentioning retro stay handled and match Python
    const handledCases: { name: string; content: string }[] = [
      { name: "apostrophe alone (valid YAML)", content: "label: Bob's note\n" },
      {
        name: "F6b: comment mentioning retro above valid repo_aliases",
        content: "# Only a note about retro\nrepo_aliases:\n  other: x\n",
      },
    ];
    for (const c of handledCases) {
      writeFileSync(assetsPath, c.content);
      const row1 = runRetroUpstream("retro-check", ["--repo", "demo"], {
        cwd: work,
        assetsPath,
        env,
      });
      assert.equal(row1.status, "handled", `row 1 must stay handled for ${c.name}`);
      assert.deepEqual(
        { exitCode: row1.exitCode, stdout: row1.stdout, stderr: row1.stderr },
        py(work, ["--repo", "demo"], env),
      );
    }
  });
});

void test("F5, F6, F7, F8, F9 regressions", () => {
  withBox((box) => {
    const cfg = join(box, ".config/agent-orchestration");
    const work = join(box, "work");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(work, { recursive: true });
    const ledger = join(cfg, "ledger.jsonl");
    const assetsPath = join(cfg, "assets.yaml");
    const env = makeEnv(box);
    const liveTs = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}`;
    writeFileSync(
      ledger,
      JSON.stringify({
        ts: liveTs + "-00:00",
        event: "retro",
        phase: "start",
        claim: "c1",
        repo: "demo",
      }) + "\n",
    );

    // F9: -00:00 normalizes to +00:00 and matches Python
    const f9 = runRetroUpstream("retro-check", ["--repo", "demo"], { cwd: work, assetsPath, env });
    assert.equal(f9.status, "handled");
    assert.deepEqual(
      { exitCode: f9.exitCode, stdout: f9.stdout, stderr: f9.stderr },
      py(work, ["--repo", "demo"], env),
    );
    assert.ok(f9.stdout.includes("+00:00"));

    for (const label of ["org/repo#12", "/tmp/private/12", "./work/12/"]) {
      const args = ["--repo", "demo", "--dispatch", label, "--claim", "c-1", "--release"];
      const released = runRetroUpstream("retro-check", args, { cwd: work, assetsPath, env });
      assert.equal(released.status, "handled");
      const { exitCode, stdout, stderr } = released;
      assert.deepEqual({ exitCode, stdout, stderr }, py(work, args, env));
    }
    const omittedClaim = runRetroUpstream(
      "retro-check",
      ["--repo", "demo", "--dispatch", "12", "--release"],
      { cwd: work, assetsPath, env },
    );
    assert.equal(omittedClaim.status, "handled");
    assert.deepEqual(
      { exitCode: omittedClaim.exitCode, stdout: omittedClaim.stdout, stderr: omittedClaim.stderr },
      py(work, ["--repo", "demo", "--dispatch", "12", "--release"], env),
    );

    // F6: quoted/spaced retro keys, repo_aliases, and repos all defer
    for (const yaml of [
      '"retro": {}\n',
      "retro : {}\n",
      "repo_aliases:\n  /path/to/orchard: grove\n",
      "repos:\n  /path/to/orchard: grove\n",
    ]) {
      writeFileSync(assetsPath, yaml);
      assert.equal(
        runRetroUpstream("retro-check", ["--repo", "demo"], { cwd: work, assetsPath, env }).status,
        "defer",
        `must defer for assets YAML: ${yaml}`,
      );
    }
    rmSync(assetsPath);

    // F7: subdir with its own policy defers; Review-options defers
    const repo = join(box, "repo");
    gitRepo(repo, "# Root Policy\n\n- Implement: use subagents\n");
    const sub = join(repo, "sub");
    mkdirSync(join(sub, ".agents"), { recursive: true });
    writeFileSync(join(sub, ".agents/orchestration.md"), "# Sub\n");
    assert.equal(
      runRetroUpstream("retro-check", ["--repo", "demo"], { cwd: sub, assetsPath, env }).status,
      "defer",
    );
    const withReviewOpts = join(box, "review-opts");
    gitRepo(withReviewOpts, '- Review-options: {"bogus": true}\n');
    assert.equal(
      runRetroUpstream("retro-check", ["--repo", "demo"], {
        cwd: withReviewOpts,
        assetsPath,
        env,
      }).status,
      "defer",
    );

    // F8: --repo-dir starting with '~' expands via HOME and holds exit 3 when unreadable
    const base = "0".repeat(40);
    const head = "1".repeat(40);
    const f8 = runRetroUpstream(
      "retro-check",
      [
        "--repo",
        "demo",
        "--landing-lane",
        "reviewed-pr",
        "--repo-dir",
        "~/orchard",
        "--base",
        base,
        "--head",
        head,
      ],
      { cwd: work, assetsPath, env },
    );
    assert.equal(f8.status, "handled");
    assert.equal(f8.exitCode, 3);
    assert.ok(f8.stdout.includes("error: cannot verify the final retro lane ("), f8.stdout);
    assert.ok(f8.stdout.includes("action: hold landing; "), f8.stdout);
  });
});

void test("F10, F11, F12 regressions: preferences/retros, alias keys, landing-lane invalid assets", () => {
  withBox((box) => {
    const cfg = join(box, ".config/agent-orchestration");
    const work = join(box, "work");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(work, { recursive: true });
    const ledger = join(cfg, "ledger.jsonl");
    const assetsPath = join(cfg, "assets.yaml");
    const env = makeEnv(box);
    const liveTs = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(
      ledger,
      JSON.stringify({ ts: liveTs, event: "retro", phase: "start", claim: "c1", repo: "demo" }) +
        "\n",
    );

    const deferAssets: { name: string; content: string | Buffer }[] = [
      { name: "F10: preferences: false", content: "preferences: false\n" },
      { name: "F10: preferences.ledger non-mapping", content: "preferences:\n  ledger: []\n" },
      { name: "F10: retros: {}", content: "retros: {}\n" },
      {
        name: "F11: repo_aliases key with whitespace",
        content: "repo_aliases:\n  ' repo ': other\n",
      },
      {
        name: "F11: repo_aliases key with U+001F",
        content: 'repo_aliases:\n  "\u001frepo\u001f": other\n',
      },
      {
        name: "F11: repo_aliases key with backslash",
        content: "repo_aliases:\n  'owner\\repo': other\n",
      },
    ];
    for (const c of deferAssets) {
      writeFileSync(assetsPath, c.content);
      const before = readdirSync(cfg).sort();
      const row1 = runRetroUpstream("retro-check", ["--repo", "demo"], {
        cwd: work,
        assetsPath,
        env,
      });
      if (c.name.startsWith("F10: preferences")) assertRefused(row1);
      else assert.equal(row1.status, "defer", c.name);
      assert.deepEqual(readdirSync(cfg).sort(), before, `row 1 must not write for ${c.name}`);

      const row4 = runRetroUpstream(
        "retro-check",
        ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"],
        { cwd: work, assetsPath, env },
      );
      if (c.name.startsWith("F10: preferences")) assertRefused(row4);
      else assert.equal(row4.status, "defer", c.name);
      assert.deepEqual(readdirSync(cfg).sort(), before, `row 4 must not write for ${c.name}`);
    }

    // F12: --landing-lane with invalid UTF-8 assets.yaml and --base HEAD --head HEAD defers to Python (exit 1)
    const repo = join(box, "f12-repo");
    gitRepo(repo);
    writeFileSync(assetsPath, Buffer.from([0x76, 0x3a, 0x20, 0xff, 0x0a]));
    const landingArgv = [
      "--repo",
      "demo",
      "--landing-lane",
      "reviewed-pr",
      "--base",
      "HEAD",
      "--head",
      "HEAD",
    ];
    const f12 = runRetroUpstream("retro-check", landingArgv, {
      cwd: repo,
      assetsPath,
      env,
    });
    assertRefused(f12, "F12: landing-lane must refuse invalid UTF-8 assets.yaml");
    assert.equal(py(repo, landingArgv, env).exitCode, 1);
  });
});

void test("Control #116: runtime/launcher AO_* env vars run natively while steering vars defer", () => {
  withBox((box) => {
    const cfg = join(box, ".config/agent-orchestration");
    const work = join(box, "work");
    mkdirSync(cfg, { recursive: true });
    const assetsPath = join(cfg, "assets.yaml");
    const ledger = join(cfg, "ledger.jsonl");
    const { base, head } = gitRepo(work);
    const liveTs = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(
      ledger,
      JSON.stringify({ ts: liveTs, event: "retro", phase: "start", claim: "c1", repo: "demo" }) +
        "\n",
    );

    const routes: { name: string; argv: string[]; exitCode: number }[] = [
      { name: "live report", argv: ["--repo", "demo"], exitCode: 0 },
      {
        name: "release missing",
        argv: ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"],
        exitCode: 1,
      },
      {
        name: "landing lane",
        argv: ["--repo", "demo", "--landing-lane", "reviewed-pr", "--base", base, "--head", head],
        exitCode: 3,
      },
    ];

    const stubBin = join(box, "stub-bin");
    mkdirSync(stubBin, { recursive: true });
    writeFileSync(join(stubBin, "python3"), "#!/bin/sh\nexit 97\n");
    chmodSync(join(stubBin, "python3"), 0o755);
    const stubPath = `${stubBin}:${process.env.PATH ?? "/usr/bin:/bin"}`;

    const runtimeEnvs: Record<string, string>[] = [
      { AO_ENGINE: "ts" },
      { AO_ENGINE: "ts", AO_CMD_GUARD: "1" },
      { AO_ENGINE: "hybrid" },
      { AO_NATIVE: "1" },
      { AO_PYTHON_CLI: ORACLE },
      { AO_ENGINE_BIN: "/nonexistent/orch" },
      {
        AO_ENGINE: "ts",
        AO_NATIVE: "1",
        AO_PYTHON_CLI: ORACLE,
        AO_BIN_CACHE_DIR: join(box, "cache"),
        AO_ENGINE_RECORD: "0",
        AO_OFFLINE: "1",
      },
    ];

    for (const route of routes) {
      const baseline = py(work, route.argv, makeEnv(box));
      assert.equal(baseline.exitCode, route.exitCode, route.name);
      for (const extra of runtimeEnvs) {
        const env = makeEnv(box, extra);
        const ts = runRetroUpstream("retro-check", route.argv, { cwd: work, assetsPath, env });
        assert.equal(
          ts.status,
          "handled",
          `${route.name} must not defer with ${JSON.stringify(extra)}`,
        );
        assert.deepEqual(
          { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
          baseline,
          `${route.name} parity with ${JSON.stringify(extra)}`,
        );
      }

      // End-to-end through cli.ts under AO_ENGINE=ts (and with AO_CMD_GUARD=1): answers natively,
      // never falls back to the python3 stub (exit 97).
      for (const extra of [
        { AO_ENGINE: "ts", PATH: stubPath },
        { AO_ENGINE: "ts", AO_CMD_GUARD: "1", PATH: stubPath },
      ]) {
        const res = runCli(work, route.argv, makeEnv(box, extra));
        assert.equal(
          res.exitCode,
          route.exitCode,
          `${route.name} via cli.ts with ${JSON.stringify(extra)}`,
        );
        assert.deepEqual(
          res,
          baseline,
          `${route.name} cli.ts parity with ${JSON.stringify(extra)}`,
        );
      }

      // End-to-end through cli.ts under AO_ENGINE=hybrid: defers to Python (exit 97) because
      // retro-check is not yet promoted in slice-router/stages.ts (not because of STEERING).
      const hybrid = runCli(
        work,
        route.argv,
        makeEnv(box, { AO_ENGINE: "hybrid", PATH: stubPath }),
      );
      assert.equal(
        hybrid.exitCode,
        97,
        `${route.name} via cli.ts under AO_ENGINE=hybrid must defer to Python`,
      );

      for (const steering of [
        { AO_LEDGER_CACHE: "0" },
        { ORCH_BIN: "/nonexistent/orch" },
        { GIT_DIR: "/nonexistent" },
        { AGENT_ORCHESTRATION_HARNESS: "codex" },
      ]) {
        const ts = runRetroUpstream("retro-check", route.argv, {
          cwd: work,
          assetsPath,
          env: makeEnv(box, steering),
        });
        assert.equal(ts.status, "defer", `${route.name} with ${JSON.stringify(steering)}`);
      }

      const withPrivateTerms = runRetroUpstream("retro-check", route.argv, {
        cwd: work,
        assetsPath,
        env: makeEnv(box, { AO_PRIVATE_TERMS: join(box, "terms.txt") }),
      });
      assert.deepEqual(
        withPrivateTerms,
        { status: "handled", ...baseline },
        `${route.name} handles AO_PRIVATE_TERMS natively with parity`,
      );
    }
  });
});

void test("retro-check --upstream handles plain assets and clean archives, defers on dirty archive or steering", () => {
  withBox((box) => {
    const work = join(box, "orchard");
    const cfg = join(box, ".config/agent-orchestration");
    const assetsPath = join(cfg, "assets.yaml");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(assetsPath, "version: 1\nproviders: []\n");
    gitRepo(work);
    const claim = "449002f8bf705eba132a38364982f6e7";
    const now = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(
      join(cfg, "ledger.jsonl"),
      `${JSON.stringify({ event: "retro", phase: "start", repo: "orchard", ts: now, claim })}\n`,
    );
    writeFileSync(
      join(cfg, "ledger.jsonl.archive-0000000000000001"),
      `${JSON.stringify({ event: "select", repo: "orchard", ts: "2026-12-01T10:01:00+00:00" })}\n`,
    );
    const argv = [
      "--repo",
      "orchard",
      "--claim",
      claim,
      "--upstream",
      "https://github.com/maintainers/skill/issues/1",
      "--target-repo",
      "maintainers/skill",
      "--issue-body",
      "issue.md",
    ];
    const oracleWithTerms = py(
      work,
      argv,
      makeEnv(box, { AO_PRIVATE_TERMS: join(box, "terms.txt") }),
    );
    const tsWithTerms = runRetroUpstream("retro-check", argv, {
      cwd: work,
      assetsPath,
      env: makeEnv(box, { AO_PRIVATE_TERMS: join(box, "terms.txt") }),
    });
    assert.equal(tsWithTerms.status, "handled");
    assert.equal(tsWithTerms.exitCode, oracleWithTerms.exitCode);
    assert.equal(tsWithTerms.stdout, oracleWithTerms.stdout);
    assert.equal(tsWithTerms.stderr, oracleWithTerms.stderr);

    const beforeFiles = readdirSync(cfg).sort();
    const steered = runRetroUpstream("retro-check", argv, {
      cwd: work,
      assetsPath,
      env: makeEnv(box, { AO_LEDGER_CACHE: "0" }),
    });
    assert.equal(steered.status, "defer");
    assert.deepEqual(readdirSync(cfg).sort(), beforeFiles);

    const oracle = py(work, argv, makeEnv(box));
    const ts = runRetroUpstream("retro-check", argv, {
      cwd: work,
      assetsPath,
      env: makeEnv(box, { AO_ENGINE: "ts", GIT_EDITOR: "true" }),
    });
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, 1);
    assert.equal(
      ts.stdout,
      "action: link the local tracking issue to a reserved group in this retro claim first\n",
    );
    assert.equal(ts.stderr, "");
    assert.equal(ts.exitCode, oracle.exitCode);
    assert.equal(ts.stdout, oracle.stdout);
    assert.equal(ts.stderr, oracle.stderr);

    writeFileSync(
      join(cfg, "ledger.jsonl.archive-0000000000000002"),
      `${JSON.stringify({ event: "filing", repo: "orchard", ts: now, claim })}\n`,
    );
    const afterDirty = readdirSync(cfg).sort();
    const dirty = runRetroUpstream("retro-check", argv, {
      cwd: work,
      assetsPath,
      env: makeEnv(box),
    });
    assert.equal(dirty.status, "defer");
    assert.deepEqual(readdirSync(cfg).sort(), afterDirty);
  });
});

for (const stamp of ["gate", "2026-12-20T11:00:00.000001Z", "2026-12-21T11:00:00.000500Z"]) {
  void test(`live report matches Python for ${stamp}`, () =>
    withBox((box) => {
      const dir = join(box, ".config/agent-orchestration");
      mkdirSync(dir, { recursive: true });
      const repo = "demo";
      const ts = "2026-12-21T10:00:00Z";
      const marker = { ts, repo, event: "retro", phase: "start", claim: "c1" };
      const gates = Array.from({ length: 4 }, (_, i) =>
        ["held", "resolved-followups-done"].map((reason) => ({
          ts,
          event: "gate",
          gate: "land-check",
          reason,
          ref: `demo/${i}`,
        })),
      ).flat();
      const events =
        stamp === "gate" ? gates : [{ ts: stamp, event: "dispatch-exempt", repo, ref: "9" }];
      writeFileSync(
        join(dir, "ledger.jsonl"),
        [...events, marker].map((row) => JSON.stringify(row)).join("\n") + "\n",
      );
      const argv = ["--repo", repo, "--now", "2026-12-21T11:00:00+00:00"];
      const env = makeEnv(box);
      const result = runRetroUpstream("retro-check", argv, {
        cwd: box,
        assetsPath: join(dir, "assets.yaml"),
        env,
      });
      assert.equal(result.status, "handled");
      const { exitCode, stdout, stderr } = result;
      assert.deepEqual({ exitCode, stdout, stderr }, py(box, argv, env));
      if (stamp === "gate")
        assert.ok(
          stdout.startsWith("gate friction: land-check manual clears 4/4 (100% > 30%)\naction:"),
        );
      else assert.equal(stdout.includes("exempt dispatches:"), stamp.endsWith("001Z"));
    }));
}

void test("live report replays archived confirmations at microsecond precision without writing", () =>
  withBox((box) => {
    const dir = join(box, ".config/agent-orchestration");
    mkdirSync(dir, { recursive: true });
    const repo = "demo";
    const ts = "2026-12-21T10:00:00Z";
    const marker = { repo, ts, event: "retro", phase: "start", claim: "c1" };
    const confirmed = (ref: string, stamp: string) => ({
      repo,
      ts: stamp,
      ref,
      event: "dispatch-exempt",
      reservation_state: "confirmed",
    });
    const archive = join(dir, "ledger.jsonl.archive-0000000000000001");
    const rows = [
      marker,
      confirmed("inside", "2026-12-20T11:00:00.000001Z"),
      confirmed("boundary", "2026-12-20T11:00:00Z"),
      confirmed("future", "2026-12-21T11:00:00.000001Z"),
      confirmed("released", ts),
      confirmed("still-live", ts),
    ];
    const json = (items: readonly unknown[]) =>
      items.map((item) => JSON.stringify(item)).join("\n") + "\n";
    writeFileSync(archive, json(rows));
    const argv = ["--repo", repo, "--now", "2026-12-21T11:00:00Z"];
    const env = makeEnv(box);
    for (const count of [3, 2]) {
      if (count === 2)
        writeFileSync(
          join(dir, "ledger.jsonl"),
          json([
            { ...confirmed("released", ts), reservation_state: "released" },
            {
              ...confirmed("still-live", "2026-12-21T11:00:00.000001Z"),
              reservation_state: "released",
            },
          ]),
        );
      const before = readdirSync(dir);
      const result = runRetroUpstream("retro-check", argv, {
        cwd: box,
        assetsPath: join(dir, "assets.yaml"),
        env,
      });
      assert.equal(result.status, "handled");
      const { exitCode, stdout, stderr } = result;
      assert.equal(
        stdout,
        `exempt dispatches: ${count} in the last 24 h\naction: retro already running (started 2026-12-21T10:00:00+00:00)\n`,
      );
      assert.deepEqual(readdirSync(dir), before);
      assert.equal(readFileSync(archive, "utf8"), json(rows));
      assert.deepEqual({ exitCode, stdout, stderr }, py(box, argv, env));
    }
  }));
