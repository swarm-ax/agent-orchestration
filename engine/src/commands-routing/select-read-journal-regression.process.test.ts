import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { runSelect, type RoutingEnv } from "./entry.ts";

// Fixture helpers mirror select-tail-matrix-inputs.process.test.ts.
const REVIEW_ARGS = "--role reviewer --implementer claude-opus-5-5 --complexity standard --risk low --available claude:claude-opus-5-5,codex:gpt-6-2-sol".split(" ");
const PULL = "github.com/acme/orchard#7";
const jsonLine = (row: Record<string, unknown>): string => `${JSON.stringify(row)}\n`;
const provenRound = (
  at: number,
  num = 7,
  runId = `run-${at}0`,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  event: "review-round",
  ts: `2026-03-01T1${at}:00:00+00:00`,
  repo: "orchard",
  ref: `github.com/acme/orchard#${num}`,
  run_id: runId,
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "acme/orchard",
    kind: "pr",
    item_id: String(num),
    proof: { fetch: "github.com/acme/orchard" },
  },
  round: at + 1,
  outcome: "findings",
  ...extra,
});


type Box = { root: string; work: string; ledger: string; env: RoutingEnv };
function createBox(setup: { rawLedger: string }): Box {
  const root = mkdtempSync(join(tmpdir(), "select-journal-"));
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work, { recursive: true });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n");
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(ledger, setup.rawLedger);
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"), AGENT_ORCHESTRATION_ASSETS: assetsPath, LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1", AO_HOST_ID: "test-host", GIT_CONFIG_NOSYSTEM: "1" };
  for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/orchard.git"]]) {
    const result = spawnSync("git", args, { cwd: work, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  return { root, work, ledger, env: { cwd: work, assetsPath, repoRoot: work, env } };
}

const argv = [...REVIEW_ARGS, "--ref", PULL, "--run-id", "auto"];
const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function pythonHolds(b: Box): void {
  const before = readFileSync(b.ledger, "utf8");
  const result = spawnSync("python3", ["-I", orch, "select", ...argv], {
    cwd: b.work, env: b.env.env, encoding: "utf8", timeout: 60_000,
  });
  assert.equal(result.status, 3, `Python: ${result.stdout} ${result.stderr}`);
  assert.match(result.stdout, /review-round --cap/);
  console.log("Python: exit=3 action=review-round --cap ledger unchanged");
  assert.equal(readFileSync(b.ledger, "utf8"), before);
}

function underLock(b: Box, mutate: () => void, setup?: () => void): void {
  let expectedLedger = "";
  const originalExec = DatabaseSync.prototype.exec;
  let armed = false;
  let mutated = false;
  DatabaseSync.prototype.exec = function (sql: string) {
    const result = originalExec.call(this, sql);
    if (armed && !mutated && sql.trim().toUpperCase() === "BEGIN IMMEDIATE") {
      mutated = true;
      mutate();
      expectedLedger = readFileSync(b.ledger, "utf8");
    }
    return result;
  };
  try {
    setup?.();
    resetWrite();
    const result = runSelect(argv, { ...b.env, selectHooks: { beforeLock: () => { armed = true; } } });
    assert.equal(mutated, true, "mutation must occur under the lock");
    const after = readFileSync(b.ledger, "utf8");
    const receipt = after.split("\n").filter(Boolean).some((line) => JSON.parse(line).event === "select-receipt");
    const wrote = writeGuard(["select", ...argv]) !== undefined;
    console.log(`engine=${result.kind === "handled" ? result.exitCode : result.kind} receipt=${receipt} wrote=${wrote}`);
    assert.equal(after, expectedLedger, "Python holds: ledger must remain unchanged");
    assert.equal(receipt, false, "Python holds: no select-receipt may be written");
    assert.equal(wrote, false, "Python holds: engine must not write");
    assert.ok(result.kind === "defer" || result.exitCode === 3, "engine must hold or defer");
  } finally {
    DatabaseSync.prototype.exec = originalExec;
  }
}

await test("E3 select rejects an in-place ledger prefix rewrite followed by an append", () => {
  const after = [0, 1, 2].map((i) => jsonLine(provenRound(i))).join("");
  const pad = jsonLine({event: "usage", x: " ".repeat(after.length - jsonLine({event: "usage", x: ""}).length)});
  const finalLedger = after + jsonLine({event: "usage"});
  const b = createBox({rawLedger: pad});
  try {
    writeFileSync(b.ledger, finalLedger);
    pythonHolds(b);
    writeFileSync(b.ledger, pad);
    const inode = statSync(b.ledger).ino;
    underLock(b, () => {
      writeFileSync(b.ledger, finalLedger);
      assert.equal(statSync(b.ledger).ino, inode);
    });
  } finally { rmSync(b.root, {recursive: true, force: true}); }
});

await test("E3 select rejects policy changes between fingerprint and policy read", () => {
  const b = createBox({rawLedger: jsonLine(provenRound(0))});
  const path = join(b.work, "AGENTS.md");
  const line = '- Review-options: {"max_rounds":1}\n';
  const policy = readFileSync(path, "utf8") + line;
  writeFileSync(path, policy);
  const originalRead = fs.readFileSync;
  let removed = false;
  try {
    pythonHolds(b);
    underLock(b, () => {
      assert.equal(removed, true, "fingerprint must read original policy before lock");
      writeFileSync(path, policy);
    }, () => {
      fs.readFileSync = ((...args: Parameters<typeof originalRead>) => {
        const data = originalRead(...args);
        if (!removed && String(args[0]) === path && new Error().stack?.includes("textOf")) {
          removed = true;
          writeFileSync(path, policy.replace(line, ""));
        }
        return data;
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
    });
    assert.equal(removed, true, "fingerprint must read original policy");
  } finally {
    fs.readFileSync = originalRead;
    syncBuiltinESMExports();
    rmSync(b.root, {recursive: true, force: true});
  }
});
