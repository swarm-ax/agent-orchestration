// Self-contained sandbox fixtures for `g1-lock-probe.ts` (`select` and `dispatch-check`).
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

import { gatesLockPath } from "../../../src/commands/landing/forge/state-files.ts";
import { LEDGER_LOCK } from "../../../src/commands/ledger/store.ts";
import { cleanRef } from "../../../src/projection/clean-ref.ts";

export type ProbeFixture = {
  readonly root: string;
  readonly ledger: string;
  readonly plansDir: string;
  readonly repoDir: string;
  readonly cwd: string;
  readonly stateDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly defaultCommand: readonly string[];
};

export function gitCommonConfig(repoDir: string): string {
  const res = spawnSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`git rev-parse failed in ${repoDir}: ${res.stderr}`);
  return join(resolve(repoDir, res.stdout.trim()), "config");
}

export function injectMutations(realLedger: string, plansDir: string, gitConfig: string): string[] {
  const now = new Date().toISOString();
  const rows =
    JSON.stringify({ event: "usage", ts: now, repo: "other", tokens: 42 }) +
    "\n" +
    JSON.stringify({ event: "gate", ts: now, repo: "other", gate: "g1" }) +
    "\n";
  appendFileSync(realLedger, rows);

  mkdirSync(plansDir, { recursive: true });
  writeFileSync(
    join(plansDir, "other-repo-123.md"),
    [
      "Repo: other/repo",
      "## Current state",
      "| ID | State | Ref | Needs owner | Decisions |",
      "| --- | --- | --- | --- | --- |",
      '| A | pending | other/repo#123 | yes: Ship? | [{"at":"2026-01-01","question":"Ship?","text":"yes"}] |',
      "",
    ].join("\n"),
  );

  const gatesPath = `${realLedger}.gates.json`;
  const existing: Record<string, unknown> = existsSync(gatesPath)
    ? (JSON.parse(readFileSync(gatesPath, "utf8")) as Record<string, unknown>)
    : {};
  existing["select:other/#999"] = {
    gate: "select",
    ref: "other/#999",
    reason: "settings-mismatch",
    inputs: null,
    grants: {},
    followups: [],
  };
  const tmp = `${gatesPath}.g1tmp`;
  writeFileSync(tmp, JSON.stringify(existing));
  renameSync(tmp, gatesPath);

  const future = new Date(Date.now() + 60_000);
  utimesSync(gitConfig, future, future);
  appendFileSync(
    gitConfig,
    '\n[branch "g1-lock-probe-unrelated"]\n\tremote = origin\n\tmerge = refs/heads/g1-lock-probe-unrelated\n',
  );
  return [
    "ledger:usage+gate",
    "plans:other-repo-123.md",
    "gates.json:select:other/#999",
    "git:config+branch",
  ];
}

export function initPermanentLock(path: string): void {
  const fd = openSync(path, "a", 0o600);
  closeSync(fd);
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS guard(id INTEGER PRIMARY KEY CHECK(id=1)); INSERT OR IGNORE INTO guard VALUES(1); PRAGMA user_version=1; COMMIT;",
  );
  db.close();
  chmodSync(path, 0o600);
}

function buildReceipt(now: string): Record<string, unknown> {
  const rung = "codex:gpt-6-2-sol@high";
  return {
    event: "select-receipt",
    ts: now,
    repo: "orchard",
    ref: cleanRef("github.com/acme/orchard#7"),
    run_id: "g1-sel-1",
    role: "reviewer",
    complexity: "standard",
    risk: "low",
    provisional: false,
    service_tier: "default",
    rubric: null,
    rung,
    candidates: [rung],
    provider_instance: "codex",
    score_breakdown: { [rung]: { capability: 1 } },
    ref_identity: {
      version: 1,
      authority: "github.com",
      repo_path: "acme/orchard",
      kind: "pr",
      item_id: "7",
      proof: { fetch: "github.com/acme/orchard" },
    },
    task_shape: "x",
    quota_reason_mask: 0,
    host_id: "g1-probe",
    skill_version: "1.0.0",
    idempotency_key: "0".repeat(32),
  };
}

export function createProbeFixture(kind: "select" | "dispatch-check"): ProbeFixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `g1-lock-${kind}-`)));
  const home = join(root, "home");
  const aoDir = join(home, ".config", "agent-orchestration");
  const work = join(root, "work");
  const stateDir = join(home, "state");
  mkdirSync(join(aoDir, "plans"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(
    join(aoDir, "assets.yaml"),
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n",
  );
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: stateDir,
    XDG_CACHE_HOME: join(home, "cache"),
    LANG: "C.UTF-8",
    AO_NO_DAEMON: "1",
    AO_HOST_ID: "g1-probe",
    AO_ENGINE: "hybrid",
    AO_ENGINE_SHADOW: "0",
    AO_ENGINE_RECORD: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
  };
  const git = (...args: string[]) => {
    const r = spawnSync(
      "git",
      ["-c", "user.name=Probe", "-c", "user.email=probe@example.invalid", ...args],
      { cwd: work, env, encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(r.stderr);
  };
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/orchard.git");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  writeFileSync(join(aoDir, "plans", "other-repo-123.md"), "# Initial\n");
  const ledger = join(aoDir, "ledger.jsonl");
  const gatesPath = `${ledger}.gates.json`;
  writeFileSync(
    gatesPath,
    JSON.stringify({
      "select:other/#1": {
        gate: "select",
        ref: "other/#1",
        reason: "settings-mismatch",
        inputs: null,
        grants: {},
        followups: [],
      },
    }),
  );
  initPermanentLock(gatesLockPath(gatesPath));
  initPermanentLock(`${ledger}${LEDGER_LOCK}`);
  const cli = resolve(import.meta.dirname, "../../../src/cli.ts");
  if (kind === "select") {
    writeFileSync(ledger, "");
    return {
      root,
      ledger,
      plansDir: join(aoDir, "plans"),
      repoDir: work,
      cwd: work,
      stateDir,
      env,
      defaultCommand: [
        process.execPath,
        cli,
        "select",
        "--role",
        "reviewer",
        "--implementer",
        "claude-opus-5-5",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--available",
        "claude:claude-opus-5-5,codex:gpt-6-2-sol",
        "--ref",
        "github.com/acme/orchard#7",
        "--run-id",
        "auto",
      ],
    };
  }
  const now = new Date().toISOString().slice(0, 19) + "+00:00";
  writeFileSync(ledger, JSON.stringify(buildReceipt(now)) + "\n");
  return {
    root,
    ledger,
    plansDir: join(aoDir, "plans"),
    repoDir: work,
    cwd: work,
    stateDir,
    env,
    defaultCommand: [
      process.execPath,
      cli,
      "dispatch-check",
      "--ref",
      "github.com/acme/orchard#7",
      "--selection",
      "g1-sel-1",
      "--worker-run",
      "worker-1",
      "--role",
      "reviewer",
      "--provider",
      "codex",
      "--model",
      "gpt-6-2-sol",
      "--effort",
      "high",
      "--service-tier",
      "default",
    ],
  };
}
