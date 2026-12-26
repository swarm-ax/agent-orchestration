import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { runDispatchCheck } from "./entry.ts";

const oracle = resolve("../skills/agent-orchestration/scripts/orch.py");

void test("blank dispatch paths defer to the Python parser before any write", () => {
  const root = mkdtempSync(join(tmpdir(), "ao-blank-path-"));
  try {
    const work = join(root, "work");
    mkdirSync(work);
    const env = { ...process.env, HOME: root, AGENT_ORCHESTRATION_ASSETS: join(root, "assets.yaml") };
    const forms = [
      ["--ref", "r", "--selection", "s"],
      ["--ref", "r", "--expected", "p:m@low"],
      ["--ref", "r", "--selection", "s", "--observed", "observed.json"],
      ["--ref", "r", "--selection", "s", "--final-review"],
    ];
    for (const form of forms) for (const flag of ["--ledger", "--assets", "--catalog"]) {
      for (const blank of ["", "  ", "\t", "\u001c", "\u00a0", "\u2003", "\u3000"]) {
        for (const path of [[flag, blank], [`${flag}=${blank}`]]) {
          const args = [...form, ...path];
          const py = spawnSync("python3", ["-I", oracle, "dispatch-check", ...args], { cwd: work, env, encoding: "utf8" });
          assert.equal(py.status, 1, JSON.stringify(args));
          assert.match(py.stdout + py.stderr, /requires a non-empty path/, JSON.stringify(args));
          const result = runDispatchCheck(args, { cwd: work, repoRoot: work, assetsPath: env.AGENT_ORCHESTRATION_ASSETS, env });
          assert.equal(result.status, "defer", JSON.stringify(args));
          assert.deepEqual(readdirSync(work), [], JSON.stringify(args));
        }
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
