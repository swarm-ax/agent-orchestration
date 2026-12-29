import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { runDispatchCheck } from "./entry.ts";

const oracle = resolve("../skills/agent-orchestration/scripts/orch.py");

void test("blank dispatch paths match the Python error before any write", () => {
  const root = mkdtempSync(join(tmpdir(), "ao-blank-path-"));
  try {
    const work = join(root, "work");
    mkdirSync(work);
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      _AO_HANDED_OFF: "1",
      AGENT_ORCHESTRATION_ASSETS: join(root, "assets.yaml"),
    };
    const forms = [
      ["--ref", "r", "--selection", "s"],
      ["--ref", "r", "--expected", "p:m@low"],
      ["--ref", "r", "--selection", "s", "--observed", "observed.json"],
      ["--ref", "r", "--selection", "s", "--final-review"],
    ];
    assert.equal(
      runDispatchCheck(["--ledger", "  ", "--help"], {
        cwd: work,
        repoRoot: work,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
        env,
      }).status,
      "handled",
    );
    for (const form of forms)
      for (const flag of ["--ledger", "--assets", "--catalog", "--repo-dir"]) {
        for (const blank of ["", "  ", "\t", "\u001c", "\u00a0", "\u2003", "\u3000"]) {
          for (const path of [[flag, blank], [`${flag}=${blank}`]]) {
            const args = [...form, ...path];
            const py = spawnSync("python3", ["-I", oracle, "dispatch-check", ...args], {
              cwd: work,
              env,
              encoding: "utf8",
            });
            assert.equal(py.status, 1, JSON.stringify(args));
            if (path.length === 2)
              assert.ok(
                (py.stdout + py.stderr).includes("requires a non-empty path"),
                JSON.stringify(args),
              );
            const result = runDispatchCheck(args, {
              cwd: work,
              repoRoot: work,
              assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
              env,
            });
            assert.deepEqual(
              result,
              {
                status: "handled",
                exitCode: py.status,
                stdout: py.stdout,
                stderr: py.stderr,
              },
              JSON.stringify(args),
            );
            assert.deepEqual(readdirSync(work), [], JSON.stringify(args));
          }
        }
      }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
