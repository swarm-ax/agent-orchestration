import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { type Case, NOW, plan, row, runCases } from "./item-harness.process.test.ts";

// Differential parity for the spelling of the plan argument of an `item` change (see
// item-harness.process.test.ts): a hidden segment is a plain name to `realpath`, `.` and `..`
// are not. The plan sits below the home folder, where these calls run.
const ASSETS = "providers: []\n";
const PLAN = plan([row("a", "First")]);
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const cli = join(root, "engine/src/cli.ts");
const at = (name: string, path: string, extra: Partial<Case> = {}, file = path): Case => ({
  name: `item path ${name}`,
  args: [path, "a", "--state", "done", ...NOW],
  home: { "assets.yaml": ASSETS, [file]: PLAN },
  cwd: "home",
  ...extra,
});

const cases: Case[] = [
  at("in a hidden directory", ".d/p.md"),
  at("of a hidden plan file", ".p.md"),
  at("below two hidden directories", ".d/.e/p.md"),
  at("in a directory of two dots and a name", "..d/p.md"),
  at("of a parent segment", "d/../p.md", {}, "p.md"),
  at("of a current-directory segment", "./p.md", {}, "p.md"),
];

await runCases(cases);

for (const [label, target, file] of [
  ["broken symlink", "missing.md", "sub/garden.md.md"],
  ["symlink loop", "garden.md", "sub/garden.md.md"],
] as const) {
  await test(`R5: item updates ${file} when state/plans/garden.md is a ${label}`, () => {
    const runSide = (engine: "ts" | "py") => {
      const base = mkdtempSync(join(tmpdir(), "item-r5-"));
      try {
        const home = join(base, "home");
        const work = join(base, "work");
        mkdirSync(home);
        mkdirSync(join(work, "state/plans"), { recursive: true });
        mkdirSync(join(work, "sub"), { recursive: true });
        const assets = join(work, "state/assets.yaml");
        writeFileSync(assets, ASSETS);
        writeFileSync(join(work, file), plan([row("g1", "Plant")]));
        symlinkSync(target, join(work, "state/plans/garden.md"));
        const env = {
          PATH: process.env.PATH ?? "",
          HOME: home,
          AGENT_ORCHESTRATION_ASSETS: assets,
          AO_ALLOW_PYTHON: "0",
          TZ: "UTC",
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
        };
        const args = ["item", file, "g1", "--state", "in progress", ...NOW];
        const res =
          engine === "ts"
            ? spawnSync(process.execPath, [cli, ...args], { cwd: work, env, encoding: "utf8" })
            : spawnSync("python3", ["-I", orch, ...args], {
                cwd: work,
                env: { ...env, _AO_HANDED_OFF: "1" },
                encoding: "utf8",
              });
        return {
          status: res.status,
          stdout: res.stdout,
          stderr: res.stderr,
          plan: readFileSync(join(work, file), "utf8"),
        };
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    };
    const actual = runSide("ts");
    const expected = runSide("py");
    assert.deepEqual(actual, expected);
    assert.equal(actual.status, 0);
  });
}
