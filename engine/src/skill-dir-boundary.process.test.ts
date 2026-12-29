import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const repoSkill = fileURLToPath(new URL("../../skills/agent-orchestration", import.meta.url));
const box = mkdtempSync(join(tmpdir(), "ao-skill-dir-boundary-"));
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

function runCli(cwd: string, argv: string[], env: Record<string, string>) {
  const res = spawnSync(process.execPath, [cli, ...argv], {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    env: { HOME: cwd, PATH: process.env.PATH ?? "", AO_ENGINE: "ts", ...env },
  });
  assert.ifError(res.error);
  return res;
}

void test("BOARD-UNKNOWN: valid unversioned AO_SKILL_DIR falls back to versioned AO_PYTHON_CLI", () => {
  const cwd = join(box, "board-unknown");
  const plans = join(cwd, "plans");
  mkdirSync(plans, { recursive: true });
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "{}\n");

  const unversioned = makeSkill("skill-no-version");
  const versioned = makeSkill("skill-876", "8.7.6");
  const res = runCli(
    cwd,
    [
      "board",
      "--mine",
      "owner-1",
      "--ack-version",
      "8.7.6",
      "--plans-dir",
      plans,
      "--now",
      "2026-12-01T00:00:00Z",
    ],
    {
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_SKILL_DIR: unversioned,
      AO_PYTHON_CLI: join(versioned, "scripts", "orch.py"),
    },
  );
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  const ack = JSON.parse(readFileSync(join(plans, ".skill-versions.json"), "utf8")) as Record<
    string,
    string
  >;
  assert.equal(ack["owner-1"], "8.7.6");
});

void test("BOARD-INVALID: relative existing and absolute missing AO_SKILL_DIR fail naming variable", () => {
  const cwd = join(box, "board-invalid");
  const plans = join(cwd, "plans");
  mkdirSync(plans, { recursive: true });
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "{}\n");
  mkdirSync(join(cwd, "a"), { recursive: true });
  writeFileSync(join(cwd, "a", "SKILL.md"), "---\nname: agent-orchestration\n---\n");
  const versioned = makeSkill("skill-board-cli", "8.7.6");

  for (const bad of ["a", join(box, "board-missing")]) {
    const res = runCli(
      cwd,
      [
        "board",
        "--mine",
        "owner-bad",
        "--ack-version",
        "8.7.6",
        "--plans-dir",
        plans,
        "--now",
        "2026-12-01T00:00:00Z",
      ],
      {
        AGENT_ORCHESTRATION_ASSETS: assets,
        AO_SKILL_DIR: bad,
        AO_PYTHON_CLI: join(versioned, "scripts", "orch.py"),
      },
    );
    assert.equal(res.status, 1, `${bad}: ${res.stdout}\n${res.stderr}`);
    assert.ok(res.stdout.includes("AO_SKILL_DIR"), `${bad}: ${res.stdout}`);
  }
  assert.equal(existsSync(join(plans, ".skill-versions.json")), false);
});

void test("HIDDEN-DIR usage: relative, missing, and no-SKILL.md AO_SKILL_DIR fail with no ledger row", () => {
  const cwd = join(box, "usage-invalid");
  const sessions = join(cwd, "sessions");
  mkdirSync(sessions, { recursive: true });
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "preferences:\n  ledger:\n    usage_enabled: true\n");
  const ledger = join(cwd, "ledger.jsonl");
  const noSkillMd = join(box, "usage-no-md");
  mkdirSync(noSkillMd, { recursive: true });
  copyFileSync(join(repoSkill, "catalog.yaml"), join(noSkillMd, "catalog.yaml"));

  for (const bad of ["rel/skill", join(box, "usage-missing"), noSkillMd]) {
    const res = runCli(
      cwd,
      [
        "usage",
        "--from",
        "claude",
        "--sessions",
        sessions,
        "--ledger",
        ledger,
        "--now",
        "2026-12-01T00:00:00Z",
      ],
      {
        AGENT_ORCHESTRATION_ASSETS: assets,
        AO_SKILL_DIR: bad,
        AO_PYTHON_CLI: join(repoSkill, "scripts", "orch.py"),
      },
    );
    assert.equal(res.status, 1, `${bad}: ${res.stdout}\n${res.stderr}`);
    assert.ok(res.stdout.includes("AO_SKILL_DIR"), `${bad}: ${res.stdout}`);
  }
  assert.equal(existsSync(ledger), false);
});

void test("RPC-CONTEXT retro-check: invalid AO_SKILL_DIR returns status 1 before deferring to Python", () => {
  const cwd = join(box, "rpc-retro");
  mkdirSync(cwd, { recursive: true });
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "{}\n");
  const noSkillMd = join(box, "rpc-retro-no-md");
  mkdirSync(noSkillMd, { recursive: true });

  const context = JSON.stringify({
    cwd,
    umask: 0o022,
    env: {
      HOME: cwd,
      PATH: process.env.PATH ?? "",
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_SKILL_DIR: noSkillMd,
    },
  });
  const rpc = JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    method: "mutate",
    params: { command: "retro-check", argv: ["--repo", "r", "--dispatch", "review-invalid-dir"] },
  });
  const res = spawnSync(process.execPath, [cli, "--rpc-worker"], {
    input: `${context}\t${rpc}\n`,
    encoding: "utf8",
    timeout: 15_000,
    env: { HOME: cwd, PATH: process.env.PATH ?? "", AO_ENGINE: "ts" },
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr);
  const reply = JSON.parse(res.stdout.trim()) as {
    id?: number;
    result?: { status: number; stdout: string; writes: boolean };
  };
  assert.equal(reply.id, 7);
  assert.equal(reply.result?.status, 1, res.stdout);
  assert.equal(reply.result.writes, false, res.stdout);
  assert.ok(reply.result.stdout.includes("AO_SKILL_DIR"), res.stdout);
  assert.equal(existsSync(join(cwd, "ledger.jsonl")), false);
});
