import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { holdLockDb } from "../commands/shared/lock-db.ts";
import { cleanRef } from "../projection/clean-ref.ts";

const root = new URL("../../../", import.meta.url).pathname;
const cli = new URL("../cli.ts", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-03-02T12:00:00+00:00";
const RUNG = "claude:claude-opus-5-5@high";

function makeGitPull(work: string, env: Record<string, string>): { base: string; head: string } {
  const fixed = { ...env, GIT_AUTHOR_DATE: NOW, GIT_COMMITTER_DATE: NOW };
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const git = (...args: string[]): string => {
    const res = spawnSync("git", ["-C", work, ...author, ...args], {
      env: fixed,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/o/r.git");
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
  writeFileSync(join(work, "note.txt"), "x");
  git("add", "AGENTS.md", "note.txt");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(join(work, "note.txt"), "y");
  git("add", "note.txt");
  git("commit", "-qm", "head");
  return { base, head: git("rev-parse", "HEAD") };
}

function receiptRow(
  ref: string,
  item: string,
  runId: string,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    event: "select-receipt",
    ts: "2026-03-02T11:00:00+00:00",
    repo: "r",
    ref: cleanRef(ref),
    run_id: runId,
    role: "reviewer",
    complexity: "standard",
    risk: "low",
    rubric: null,
    rung: RUNG,
    service_tier: "default",
    candidates: [RUNG],
    provider_instance: "claude",
    score_breakdown: { [RUNG]: { capability: 2.0, measured_cost: [1, 2.5] } },
    provisional: false,
    ref_identity: {
      version: 1,
      authority: "github.com",
      repo_path: "o/r",
      kind: "pr",
      item_id: item,
      proof: { fetch: "github.com/o/r" },
    },
    task_shape: "x",
    quota_reason_mask: 0,
    host_id: "h",
    skill_version: "1.0.0",
    idempotency_key: "0".repeat(32),
    ...extra,
  });
}

function collectOutput(
  file: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function engineCommand(args: string[]): { file: string; lead: string[] } {
  const bin = process.env.AO_CONCURRENCY_BIN ?? "";
  return bin !== "" ? { file: bin, lead: args } : { file: process.execPath, lead: [cli, ...args] };
}

await test("engine and Python racing for one --final-review slot bind exactly once with no duplicate claim", async () => {
  const prRef = "github.com/o/r#12";
  const id = {
    version: 1,
    authority: "github.com",
    repo_path: "o/r",
    kind: "pr",
    item_id: "12",
    proof: { fetch: "github.com/o/r" },
  };
  for (let roundNum = 0; roundNum < 2; roundNum++) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "dc-final-race-")));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(join(home, ".config/agent-orchestration"), { recursive: true });
      mkdirSync(work, { recursive: true });
      const assets = join(home, ".config/agent-orchestration/assets.yaml");
      const ledger = join(home, ".config/agent-orchestration/ledger.jsonl");
      writeFileSync(
        assets,
        "version: 1\npreferences:\n  runtime:\n    engine: ts\n  pay_per_use: never\n" +
          "  approved_emergency: [codex:*]\nproviders:\n  - id: claude\n    models: [claude-opus-5-5]\n",
      );
      const baseEnv: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        XDG_STATE_HOME: join(home, ".local/state"),
        AGENT_ORCHESTRATION_ASSETS: assets,
        AO_HOST_ID: "host",
        AO_ENGINE: "ts",
        AO_NO_DAEMON: "1",
        AO_OFFLINE: "1",
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
      };
      const { base, head } = makeGitPull(work, baseEnv);
      const rounds = [0, 1, 2].map((at) =>
        JSON.stringify({
          event: "review-round",
          ts: "2026-03-01T11:00:00+00:00",
          repo: "r",
          ref: cleanRef(prRef),
          run_id: `run-${at}0`,
          round: at + 1,
          outcome: "findings",
          ref_identity: id,
        }),
      );
      const cap = JSON.stringify({
        event: "review-cap",
        repo: "r",
        ref: cleanRef(prRef),
        decision: "final-review",
        ts: "2026-03-02T10:00:00+00:00",
        base,
        head,
        cycle: "c".repeat(32),
        ref_identity: id,
        host_id: "h",
        skill_version: "1.0.0",
        idempotency_key: "1".repeat(32),
      });
      writeFileSync(
        ledger,
        [
          receiptRow(prRef, "12", "sel-eng", { base, head, review_families: ["claude"] }),
          receiptRow(prRef, "12", "sel-py", { base, head, review_families: ["claude"] }),
          ...rounds,
          cap,
        ].join("\n") + "\n",
      );
      const sharedArgs = (selection: string, workerRun: string) => [
        "dispatch-check",
        "--ref",
        prRef,
        "--selection",
        selection,
        "--final-review",
        "--base",
        base,
        "--head",
        head,
        "--repo-dir",
        ".",
        "--now",
        NOW,
        "--worker-run",
        workerRun,
        "--provider",
        "claude",
        "--model",
        "claude-opus-5-5",
        "--effort",
        "high",
        "--service-tier",
        "default",
      ];
      const held = holdLockDb(`${ledger}.reviews.lock.sqlite`);
      const engCmd = engineCommand(sharedArgs("sel-eng", "run-eng"));
      const pyArgs = [orch, ...sharedArgs("sel-py", "run-py")];
      const engineFirst = roundNum % 2 === 0;
      const first = engineFirst
        ? collectOutput(engCmd.file, engCmd.lead, work, baseEnv)
        : collectOutput("python3", pyArgs, work, { ...baseEnv, _AO_HANDED_OFF: "1" });
      const second = engineFirst
        ? collectOutput("python3", pyArgs, work, { ...baseEnv, _AO_HANDED_OFF: "1" })
        : collectOutput(engCmd.file, engCmd.lead, work, baseEnv);
      await new Promise((resolve) => setTimeout(resolve, 150));
      held.release();
      const results = await Promise.all([first, second]);
      const winners = results.filter((res) => res.code === 0);
      const losers = results.filter((res) => res.code !== 0);
      assert.equal(winners.length, 1, `expected 1 winner: ${JSON.stringify(results)}`);
      assert.equal(losers.length, 1, `expected 1 loser: ${JSON.stringify(results)}`);
      assert.equal(winners[0]?.stdout.includes("dispatch-check: ok"), true);
      const rows = readFileSync(ledger, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const boundCaps = rows.filter(
        (row) => row.event === "review-cap" && typeof row.worker_run === "string",
      );
      const boundSelects = rows.filter((row) => row.event === "select");
      const checks = rows.filter((row) => row.event === "dispatch-check");
      assert.equal(
        boundCaps.length,
        1,
        `duplicate review-cap claims: ${JSON.stringify(boundCaps)}`,
      );
      assert.equal(
        boundSelects.length,
        1,
        `duplicate select binds: ${JSON.stringify(boundSelects)}`,
      );
      assert.equal(checks.length, 1, `duplicate dispatch-check rows: ${JSON.stringify(checks)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

await test("concurrent engine and Python dispatch-check writes rotate cleanly with ledger.index true", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dc-rot-index-")));
  try {
    const home = join(dir, "home");
    const work = join(dir, "work");
    mkdirSync(join(home, ".config/agent-orchestration"), { recursive: true });
    mkdirSync(work, { recursive: true });
    const assets = join(home, ".config/agent-orchestration/assets.yaml");
    const ledger = join(home, ".config/agent-orchestration/ledger.jsonl");
    writeFileSync(
      assets,
      "version: 1\npreferences:\n  runtime:\n    engine: ts\n  pay_per_use: never\n" +
        "  approved_emergency: [codex:*]\n  ledger:\n    rotate_bytes: 1200\n    index: true\n" +
        "providers:\n  - id: claude\n    models: [claude-opus-5-5]\n",
    );
    const baseEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_STATE_HOME: join(home, ".local/state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_HOST_ID: "host",
      AO_ENGINE: "ts",
      AO_NO_DAEMON: "1",
      AO_OFFLINE: "1",
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
    };
    makeGitPull(work, baseEnv);
    const workers = 6;
    const seedLines = Array.from({ length: workers }, (_, i) =>
      receiptRow(`github.com/o/r#${i + 10}`, String(i + 10), `sel-${i}`),
    );
    writeFileSync(ledger, seedLines.join("\n") + "\n");
    const held = holdLockDb(`${ledger}.write.lock.sqlite`);
    const children = Array.from({ length: workers }, (_, i) => {
      const args = [
        "dispatch-check",
        "--ref",
        `github.com/o/r#${i + 10}`,
        "--selection",
        `sel-${i}`,
        "--now",
        NOW,
        "--worker-run",
        `run-${i}`,
        "--provider",
        "claude",
        "--model",
        "claude-opus-5-5",
        "--effort",
        "high",
        "--service-tier",
        "default",
      ];
      if (i % 2 === 0) {
        const cmd = engineCommand(args);
        return spawn(cmd.file, cmd.lead, {
          cwd: work,
          env: baseEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
      return spawn("python3", [orch, ...args], {
        cwd: work,
        env: { ...baseEnv, _AO_HANDED_OFF: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    });
    const exits = Promise.all(children.map((child) => once(child, "exit")));
    await new Promise((resolve) => setTimeout(resolve, 150));
    held.release();
    const codes = await exits;
    assert.deepEqual(
      codes,
      children.map(() => [0, null]),
    );
    const cfgDir = join(home, ".config/agent-orchestration");
    const archives = readdirSync(cfgDir)
      .filter((name) => name.startsWith("ledger.jsonl.archive-"))
      .sort();
    assert.ok(archives.length >= 2, `expected rotation archives, got ${archives.length}`);
    const allRows = [...archives, "ledger.jsonl"].flatMap((name) =>
      readFileSync(join(cfgDir, name), "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
    const selects = allRows
      .filter((row) => row.event === "select")
      .map((row) => String(row.worker_run))
      .sort();
    const checks = allRows
      .filter((row) => row.event === "dispatch-check")
      .map((row) => String(row.run_id))
      .sort();
    const expectedRuns = Array.from({ length: workers }, (_, i) => `run-${i}`).sort();
    assert.deepEqual(selects, expectedRuns);
    assert.deepEqual(checks, expectedRuns);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
