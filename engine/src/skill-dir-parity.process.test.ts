import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const repoSkill = fileURLToPath(new URL("../../skills/agent-orchestration", import.meta.url));
const box = mkdtempSync(join(tmpdir(), "ao-skill-dir-parity-"));
after(() => rmSync(box, { recursive: true, force: true }));

function makeSkill(name: string, version?: string): string {
  const dir = join(box, name);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "references"), { recursive: true });
  const header =
    version !== undefined
      ? `---\nname: agent-orchestration\nmetadata:\n  version: "${version}"\n---\n`
      : "---\nname: agent-orchestration\n---\n";
  writeFileSync(join(dir, "SKILL.md"), header);
  writeFileSync(
    join(dir, "references", "changelog.md"),
    `# Changelog\n\n## ${version ?? "0.0.1"}\n- note\n`,
  );
  writeFileSync(join(dir, "scripts", "orch.py"), "");
  return dir;
}

function repoVersion(): string {
  const lines = readFileSync(join(repoSkill, "SKILL.md"), "utf8").split("\n");
  const line = lines.find((entry) => entry.trimStart().startsWith("version:"));
  assert.ok(line !== undefined, "repo SKILL.md version line");
  const version = line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'));
  assert.ok(version.length > 0, "repo SKILL.md version");
  return version;
}

function invalidDirs(cwd: string): Array<[string, string]> {
  const rel = join(cwd, "rel-skill");
  mkdirSync(rel, { recursive: true });
  writeFileSync(join(rel, "SKILL.md"), "---\nname: agent-orchestration\n---\n");
  const noMd = join(box, `no-md-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(noMd, { recursive: true });
  const file = join(box, `file-${Math.random().toString(36).slice(2, 8)}`);
  writeFileSync(file, "not a dir\n");
  const missing = join(box, `missing-${Math.random().toString(36).slice(2, 8)}`);
  return [
    ["relative-existing", "rel-skill"],
    ["missing", missing],
    ["regular-file", file],
    ["no-skill-md", noMd],
  ];
}

function runCli(cwd: string, argv: string[], env: Record<string, string>, input?: string) {
  const res = spawnSync(process.execPath, [cli, ...argv], {
    cwd,
    input,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: { HOME: cwd, PATH: process.env.PATH ?? "", AO_ENGINE: "ts", ...env },
  });
  assert.ifError(res.error);
  return res;
}

function lastRowVersion(ledger: string): string | undefined {
  const lines = readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean);
  const last = lines.at(-1);
  if (last === undefined || last === "") return undefined;
  return (JSON.parse(last) as { skill_version?: string }).skill_version;
}

const LOG_ARGV = [
  "log",
  "--event",
  "select",
  "--repo",
  "r",
  "--complexity",
  "trivial",
  "--risk",
  "low",
  "--provider",
  "p",
  "--model",
  "m",
  "--effort",
  "low",
  "--role",
  "reviewer",
  "--now",
  "2026-12-01T00:00:00Z",
];

void test("BOARD-UNKNOWN: unversioned AO_SKILL_DIR with no AO_PYTHON_CLI falls back to module version", () => {
  const cwd = join(box, "board-unknown-no-cli");
  const plans = join(cwd, "plans");
  mkdirSync(plans, { recursive: true });
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "{}\n");
  const unversioned = makeSkill("unversioned-only");
  const version = repoVersion();
  const res = runCli(
    cwd,
    [
      "board",
      "--mine",
      "owner",
      "--ack-version",
      version,
      "--plans-dir",
      plans,
      "--now",
      "2026-12-01T00:00:00Z",
    ],
    { AGENT_ORCHESTRATION_ASSETS: assets, AO_SKILL_DIR: unversioned },
  );
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  const ack = JSON.parse(readFileSync(join(plans, ".skill-versions.json"), "utf8")) as Record<
    string,
    string
  >;
  assert.equal(ack.owner, version);
});

void test("parity: invalid AO_SKILL_DIR matches unset across CLI log, usage, board, and plan sync", () => {
  const cwd = join(box, "cli-parity");
  const plans = join(cwd, "plans");
  const sessions = join(cwd, "sessions");
  mkdirSync(plans, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "preferences:\n  ledger:\n    usage_enabled: true\n");
  const plan = join(plans, "sample.md");
  writeFileSync(plan, "# Plan\n\n## Current state\n\n| Item | State |\n|---|---|\n| a | open |\n");
  const version = repoVersion();
  const baseEnv = { AGENT_ORCHESTRATION_ASSETS: assets };

  const unsetLog = runCli(cwd, [...LOG_ARGV, "--ref", "unset"], baseEnv);
  const unsetVersion = lastRowVersion(join(cwd, "ledger.jsonl"));
  assert.equal(unsetLog.status, 0, unsetLog.stderr);

  const unsetUsage = runCli(
    cwd,
    ["usage", "--from", "claude", "--sessions", sessions, "--now", "2026-12-01T00:00:00Z"],
    baseEnv,
  );
  const unsetBoard = runCli(
    cwd,
    [
      "board",
      "--mine",
      "owner-unset",
      "--ack-version",
      version,
      "--plans-dir",
      plans,
      "--now",
      "2026-12-01T00:00:00Z",
    ],
    baseEnv,
  );
  const unsetSync = runCli(cwd, ["plan", "sync", "--file", plan], baseEnv);

  for (const [label, bad] of invalidDirs(cwd)) {
    const env = { ...baseEnv, AO_SKILL_DIR: bad };
    const log = runCli(cwd, [...LOG_ARGV, "--ref", label], env);
    assert.equal(log.status, unsetLog.status, label);
    assert.equal(lastRowVersion(join(cwd, "ledger.jsonl")), unsetVersion, label);

    const usage = runCli(
      cwd,
      ["usage", "--from", "claude", "--sessions", sessions, "--now", "2026-12-01T00:00:00Z"],
      env,
    );
    assert.equal(usage.status, unsetUsage.status, label);

    const board = runCli(
      cwd,
      [
        "board",
        "--mine",
        `owner-${label}`,
        "--ack-version",
        version,
        "--plans-dir",
        plans,
        "--now",
        "2026-12-01T00:00:00Z",
      ],
      env,
    );
    assert.equal(board.status, unsetBoard.status, label);

    const sync = runCli(cwd, ["plan", "sync", "--file", plan], env);
    assert.equal(sync.status, unsetSync.status, label);
  }
});

void test("parity: --rpc batch and --rpc-worker honor valid 9.8.7 and match unset on invalid AO_SKILL_DIR", () => {
  const cwd = join(box, "rpc-parity");
  mkdirSync(cwd, { recursive: true });
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "{}\n");
  const ledger = join(cwd, "ledger.jsonl");
  const custom = makeSkill("rpc-987", "9.8.7");

  const batch = JSON.stringify([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "log", argv: [...LOG_ARGV.slice(1), "--ref", "b1"] },
    },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "mutate",
      params: { command: "log", argv: [...LOG_ARGV.slice(1), "--ref", "b2"] },
    },
  ]);
  const unsetBatch = runCli(cwd, ["--rpc"], { AGENT_ORCHESTRATION_ASSETS: assets }, batch + "\n");
  assert.equal(unsetBatch.status, 0, unsetBatch.stderr);
  const unsetVer = lastRowVersion(ledger);

  const validWorker = runCli(
    cwd,
    ["--rpc-worker"],
    {},
    `${JSON.stringify({
      cwd,
      umask: 0o022,
      env: {
        HOME: cwd,
        PATH: process.env.PATH ?? "",
        AGENT_ORCHESTRATION_ASSETS: assets,
        AO_SKILL_DIR: custom,
      },
    })}\t${JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "mutate",
      params: { command: "log", argv: [...LOG_ARGV.slice(1), "--ref", "valid"] },
    })}\n`,
  );
  assert.equal(validWorker.status, 0, validWorker.stderr);
  assert.equal(lastRowVersion(ledger), "9.8.7");

  for (const [label, bad] of invalidDirs(cwd)) {
    const res = runCli(
      cwd,
      ["--rpc-worker"],
      {},
      `${JSON.stringify({
        cwd,
        umask: 0o022,
        env: {
          HOME: cwd,
          PATH: process.env.PATH ?? "",
          AGENT_ORCHESTRATION_ASSETS: assets,
          AO_SKILL_DIR: bad,
        },
      })}\t${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "mutate",
        params: { command: "log", argv: [...LOG_ARGV.slice(1), "--ref", label] },
      })}\n`,
    );
    assert.equal(res.status, 0, `${label}: ${res.stderr}`);
    assert.equal(lastRowVersion(ledger), unsetVer, label);
  }
});

void test("parity: MCP stdio orch_mutate with FORCE_COLOR=1 matches unset on invalid and stamps valid 9.8.7", () => {
  const cwd = join(box, "mcp-parity");
  mkdirSync(cwd, { recursive: true });
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "{}\n");
  const ledger = join(cwd, "ledger.jsonl");
  const custom = makeSkill("mcp-987", "9.8.7");

  function callMcp(env: Record<string, string>, ref: string) {
    const init = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    });
    const call = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "orch_mutate",
        arguments: {
          op: "log",
          event: "friction",
          repo: "r",
          ref,
          note: "n",
          idempotency_key: `key-${ref}`,
        },
      },
    });
    const res = runCli(
      cwd,
      ["mcp"],
      { AGENT_ORCHESTRATION_ASSETS: assets, ...env },
      `${init}\n${call}\n`,
    );
    assert.equal(res.status, 0, `${ref}: ${res.stderr}`);
    const last = res.stdout.trim().split("\n").at(-1) ?? "{}";
    return JSON.parse(last) as {
      result?: { isError?: boolean; structuredContent?: { status?: number } };
    };
  }

  const unset = callMcp({ FORCE_COLOR: "1" }, "unset");
  assert.equal(unset.result?.isError, false);
  const unsetVer = lastRowVersion(ledger);

  const valid = callMcp({ AO_SKILL_DIR: custom }, "valid");
  assert.equal(valid.result?.isError, false);
  assert.equal(lastRowVersion(ledger), "9.8.7");

  for (const [label, bad] of invalidDirs(cwd)) {
    const r = callMcp({ FORCE_COLOR: "1", AO_SKILL_DIR: bad }, label);
    assert.equal(r.result?.isError, false, label);
    assert.equal(lastRowVersion(ledger), unsetVer, label);
  }
});
