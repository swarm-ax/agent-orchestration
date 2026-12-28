import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerMutation } from "../commands/ledger/entry.ts";

// `handback --report --receipt` on a configured host: a present sidecar records natively, every
// other sidecar path defers before the first write.
const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const assets =
  "providers:\n  - id: openai\npreferences:\n  ledger:\n    repo_aliases:\n      legacy: proj\n";
const receipt = (head: string | null) =>
  JSON.stringify({
    STATUS: "BLOCKED",
    PR: null,
    HEAD: head,
    CHECKS: "passed",
    OBSTACLES: ["need input"],
    VERIFICATION: [],
    SUMMARY: "blocked",
  });
const VALID_BLOCKED_RECEIPT = receipt(null);

function sandbox(report: string) {
  const dir = mkdtempSync(join(tmpdir(), "handback-sidecar-"));
  const home = join(dir, "home");
  const work = join(dir, "work");
  mkdirSync(home);
  mkdirSync(work);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  execFileSync("git", ["init", "-q"], { cwd: work, env });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:o/proj.git"], { cwd: work, env });
  writeFileSync(join(work, "r.md"), report);
  writeFileSync(env.AGENT_ORCHESTRATION_ASSETS, assets);
  const inputs = {
    cwd: work,
    assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
    env,
    skillVersion: "0.0.0",
  };
  return { dir, home, work, env, inputs };
}

await test("a mismatched sidecar is recorded once on a configured host, as Python does", () => {
  const box = sandbox(`STATUS: BLOCKED\n\n\`\`\`orch-receipt\n${VALID_BLOCKED_RECEIPT}\n\`\`\`\n`);
  try {
    writeFileSync(
      join(box.work, "sidecar.json"),
      receipt("0123456789abcdef0123456789abcdef01234567"),
    );
    const args = ["--ref", "task-1", "--report", "r.md", "--receipt", "sidecar.json"];
    const actual = runLedgerMutation("handback", args, box.inputs);
    const expected = spawnSync("python3", ["-I", orch, "handback", ...args], {
      cwd: box.work,
      env: box.env,
      encoding: "utf8",
    });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    assert.equal(actual.exitCode, 1);
    // Python finds the port's row under its own dedup keys and appends none.
    const rows = readFileSync(join(box.home, "ledger.jsonl"), "utf8").trim().split("\n");
    assert.equal(rows.length, 1, rows.join("\n"));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

for (const [name, sidecar] of [
  ["an empty sidecar path", ""],
  ["a home sidecar path", "~/sidecar.json"],
  ["a literal tilde sidecar", "~sidecar.json"],
  ["a missing sidecar", "none.json"],
  ["a directory sidecar", "."],
] as const) {
  await test(`a configured host defers ${name} before any write`, () => {
    const box = sandbox("STATUS: BLOCKED\n");
    try {
      writeFileSync(join(box.work, "~sidecar.json"), VALID_BLOCKED_RECEIPT);
      const args = ["--ref", "task-1", "--report", "r.md", "--receipt", sidecar];
      const result = runLedgerMutation("handback", args, box.inputs);
      assert.equal(result.status, "defer", JSON.stringify(result));
      assert.deepEqual(readdirSync(box.home), ["assets.yaml"]);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}
