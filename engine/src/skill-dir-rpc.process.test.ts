import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const box = mkdtempSync(join(tmpdir(), "ao-skill-dir-rpc-"));
after(() => rmSync(box, { recursive: true, force: true }));

function callWorker(cwd: string, env: Record<string, string>, argv: string[]) {
  const context = JSON.stringify({ cwd, umask: 0o022, env });
  const rpc = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "log", argv },
  });
  const res = spawnSync(process.execPath, [cli, "--rpc-worker"], {
    input: `${context}\t${rpc}\n`,
    encoding: "utf8",
    timeout: 15_000,
    env: { HOME: cwd, PATH: process.env.PATH ?? "", AO_ENGINE: "ts" },
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim()) as {
    result?: { status: number; stdout: string; stderr: string };
  };
}

const LOG_ARGV = [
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

void test("rpc-worker uses client AO_SKILL_DIR for ledger skill_version and errors when invalid", () => {
  const cwd = join(box, "work");
  mkdirSync(cwd, { recursive: true });
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "{}\n");
  const ledger = join(cwd, "ledger.jsonl");

  const skill = join(box, "custom-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), '---\n  version: "9.8.7"\n---\n');

  const ok = callWorker(
    cwd,
    {
      HOME: cwd,
      PATH: process.env.PATH ?? "",
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_SKILL_DIR: skill,
    },
    LOG_ARGV,
  );
  assert.equal(ok.result?.status, 0, JSON.stringify(ok));
  assert.ok(readFileSync(ledger, "utf8").includes('"skill_version":"9.8.7"'));

  const bad = callWorker(
    cwd,
    {
      HOME: cwd,
      PATH: process.env.PATH ?? "",
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_SKILL_DIR: join(box, "missing-skill"),
    },
    LOG_ARGV,
  );
  assert.equal(bad.result?.status, 1, JSON.stringify(bad));
  assert.ok(bad.result.stdout.includes("AO_SKILL_DIR"), JSON.stringify(bad));
});
