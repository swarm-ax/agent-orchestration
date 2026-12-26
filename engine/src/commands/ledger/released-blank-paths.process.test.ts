import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { runOpsCommand } from "../ops/entry.ts";
import { runPlansItem } from "../plans/entry.ts";
import { runLedgerMutation } from "./entry.ts";

const oracle = resolve("../skills/agent-orchestration/scripts/orch.py");
function tree(root: string): string {
  return JSON.stringify(
    readdirSync(root, { recursive: true })
      .map(String)
      .sort()
      .map((name) => {
        const path = join(root, name);
        return [
          name,
          statSync(path).isFile() ? readFileSync(path).toString("base64") : "directory",
        ];
      }),
  );
}
void test("released check, item, and log forms never write when Python rejects a blank path", () => {
  const root = mkdtempSync(join(tmpdir(), "ao-blank-released-"));
  const work = join(root, "work");
  mkdirSync(work);
  writeFileSync(
    join(work, "plan.md"),
    "# Plan\n\n## Current state\n\n| ID | State |\n| --- | --- |\n| a | pending |\n",
  );
  const assetsPath = join(root, "assets.yaml");
  const env = {
    HOME: root,
    PATH: process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    _AO_HANDED_OFF: "1",
  };
  const itemEnv = { cwd: work, home: root, repoRoot: work, assetsPath, env };
  const ledgerEnv = { cwd: work, assetsPath, env, skillVersion: "unknown" };
  const forms = [
    ...[[], ["--full"]].map((args) => ({
      command: "check",
      args,
      flags: ["--assets", "--catalog", "--lockfile", "--previous-discovery"],
    })),
    ...[
      ["plan.md", "a", "--note", "changed"],
      ["plan.md", "a", "--json"],
      ["ready", "plan.md"],
      ["handoff", "plan.md"],
      ["sync", "plan.md", "--apply"],
      ["lifecycle", "plan.md", "--event-file", "event.json"],
    ].map((args) => ({
      command: "item",
      args,
      flags: ["--assets", "--catalog", "--plans-dir", "--repo", "--ledger", "--repo-dir"],
    })),
    ...[
      ["--event", "select"],
      ["--event", "complete"],
      [
        "--event",
        "friction",
        "--ref",
        "r",
        "--note",
        "note",
        "--repo",
        "demo",
        "--category",
        "tool-economy",
        "--severity",
        "P2",
        "--unlinked",
      ],
      ["--event", "revert", "--ref", "r"],
      ["--event", "retro", "--repo", "demo", "--phase", "start"],
    ].map((args) => ({
      command: "log",
      args,
      flags: ["--assets", "--catalog", "--ledger", "--repo-dir"],
    })),
  ];
  try {
    for (const form of forms)
      for (const flag of form.flags)
        for (const path of [[flag, "  "], [`${flag}=  `]]) {
          const args = [...form.args, ...path];
          const py = spawnSync("python3", ["-I", oracle, form.command, ...args], {
            cwd: work,
            env,
            encoding: "utf8",
          });
          assert.equal(py.status, 1, JSON.stringify([form.command, args]));
          assert.ok(
            (py.stdout + py.stderr).includes("requires a non-empty path"),
            JSON.stringify([form.command, args, py.stderr]),
          );
          const before = tree(root);
          const result =
            form.command === "check"
              ? runOpsCommand("check", args, { cwd: work, env })
              : form.command === "item"
                ? runPlansItem(args, itemEnv)
                : runLedgerMutation("log", args, ledgerEnv);
          assert.ok(
            result.status === "defer" || result.exitCode !== 0,
            JSON.stringify([form.command, args, result]),
          );
          assert.equal(tree(root), before, JSON.stringify([form.command, args, result]));
        }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
