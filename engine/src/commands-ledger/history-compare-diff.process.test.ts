import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { Row } from "../outcomes/entry.ts";
import { ledger, of, write } from "../outcomes/synthetic.test.ts";
import { skillFile } from "../skill-dir.ts";
import { runLedgerCommand } from "./entry.ts";

const NOW = "2026-12-10T00:00:00Z";
const PAIR = "model-a,model-b";
const rung = (model: string, effort = "high") => ({
  provider: "pool-a",
  model,
  effort,
  role: "implementer",
});
const turn = (index: number, model: string, fields: Row = {}, end = "01T10:00:07.500000") => {
  const base = { ...rung(model), ref: `item-${index}`, run_id: `run-${index}`, ...fields };
  return [of("select", "01T10:00:00", base), of("complete", end, { ...base, outcome: "ok" })];
};
const shared = [
  ...turn(1, "model-b", { complexity: "standard", risk: "high" }),
  ...turn(2, "model-a", { complexity: "standard", risk: "high" }, "01T10:00:22.500000"),
  ...turn(3, "model-a", { complexity: "standard", risk: "high" }),
  ...turn(4, "model-b", { complexity: "hard", risk: "medium" }, "01T10:00:22.500000"),
  ...turn(5, "model-a", { complexity: "hard", risk: "medium" }),
  ...turn(6, "model-a"),
  ...turn(7, "model-b", { complexity: "frontier", risk: "low" }),
  of("complete", "01T10:00:00", { ref: "unattributed", role: "implementer", outcome: "ok" }),
  of("complete", "01T10:00:00", {
    ref: "unqualified",
    role: "implementer",
    model: "model-a",
    outcome: "ok",
  }),
];
const reviewed = [
  of("select", "01T10:00:00", rung("model-a")),
  of("review-round", "01T10:01:00", {
    implementer: "model-a",
    result: "findings",
    head: "a1",
    finding_classes: { security: 2 },
  }),
  of("review-round", "01T10:02:00", { implementer: "model-a", result: "clean", head: "a2" }),
  of("complete", "01T10:03:00", { ...rung("model-a"), outcome: "ok" }),
  ...turn(11, "model-b"),
];
type Case = [name: string, selector: string, rows: Row[], flags?: string[], code?: number];
const cases: Case[] = [
  ["empty", PAIR, []],
  ["one arm", PAIR, turn(1, "model-b")],
  ["identical selector", "model-a,model-a", shared, [], 1],
  ["overlapping selector", "model-a,pool-a:model-a@HIGH", shared, [], 1],
  ["malformed selector", "pool-a:,model-b", shared, [], 1],
  ["unknown model", "model-a,missing", shared],
  ["qualified and unqualified arms", "pool-a:model-a@HIGH,model-b", shared],
  [
    "distinct efforts",
    "model-a@high,model-a@low",
    [...shared, ...turn(9, "model-a", { effort: "low" })],
  ],
  ["unicode selectors", "módelo-a,模型-b", [...turn(1, "módelo-a"), ...turn(2, "模型-b")]],
  ["since inclusive with offset", PAIR, shared, ["--since", "2026-12-01T11:00:07.500000+01:00"]],
  ["since excludes a microsecond before", PAIR, shared, ["--since", "2026-12-01T10:00:07.500001Z"]],
  ["since after now", PAIR, shared, ["--since", "2026-12-11T00:00:00Z"], 1],
  ["since without offset", PAIR, shared, ["--since", "2026-12-01T00:00:00"], 1],
  ["combined filters", PAIR, shared, ["--complexity", "standard", "--risk", "high"]],
  ["empty filter", PAIR, shared, ["--complexity", "trivial"]],
  ["weighted strata, ties and coverage", PAIR, shared],
  ["multiple review rounds", PAIR, reviewed],
  ...[1, 2, 3, 4, 5, 6].map((seed): Case => [
    `generated ${seed}`,
    "other model,missing",
    ledger(seed),
  ]),
];

function snapshot(folder: string): string[] {
  return readdirSync(folder)
    .sort()
    .map((name) => `${name}:${readFileSync(join(folder, name), "base64")}`);
}

function inBox(rows: Row[], run: (folder: string, env: Record<string, string>) => void): void {
  const base = mkdtempSync(join(tmpdir(), "history-compare-"));
  try {
    const folder = write(base, 0, rows);
    const env = {
      HOME: folder,
      LANG: "C.UTF-8",
      PATH: process.env.PATH ?? "",
      PYTHONDONTWRITEBYTECODE: "1",
      AO_LEDGER_CACHE: "0",
      AGENT_ORCHESTRATION_ASSETS: join(folder, "assets.yaml"),
    };
    run(folder, env);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function oracle(folder: string, env: Record<string, string>, args: string[]) {
  return spawnSync("python3", ["-I", skillFile("scripts/orch.py"), "history", ...args], {
    cwd: folder,
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
}

for (const [name, selector, rows, flags = [], code = 0] of cases)
  await test(`history comparison matches Python: ${name}`, () => {
    inBox(rows, (folder, env) => {
      const args = ["--compare", selector, "--now", NOW, ...flags];
      const before = snapshot(folder);
      const expected = oracle(folder, env, args);
      assert.equal(expected.status, code, expected.stderr);
      assert.deepEqual(snapshot(folder), before);
      const frozen = Object.freeze(args.slice());
      const actual = runLedgerCommand("history", frozen, {
        cwd: folder,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS ?? "",
        env,
      });
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: expected.status,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
      assert.deepEqual(snapshot(folder), before);
    });
  });

await test("history comparison leaves argparse choices and their errors to Python", () => {
  inBox(shared, (cwd, env) => {
    for (const [flag, value] of [
      ["--complexity", "small"],
      ["--risk", "urgent"],
    ] as const) {
      const args = ["--compare", PAIR, "--now", NOW, flag, value];
      const before = snapshot(cwd);
      const result = runLedgerCommand("history", Object.freeze(args.slice()), {
        cwd,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS ?? "",
        env,
      });
      assert.equal(result.status, "defer");
      const expected = oracle(cwd, env, args);
      assert.equal(expected.status, 2);
      assert.equal(expected.stdout, "");
      assert.ok(expected.stderr.includes(`argument ${flag}: invalid choice: '${value}'`));
      assert.deepEqual(snapshot(cwd), before);
    }
  });
});

await test("history comparison leaves corrupt text and Python's compare cache untouched", () => {
  inBox(shared, (cwd, env) => {
    const args = Object.freeze(["--compare", PAIR, "--now", NOW]);
    const assetsPath = env.AGENT_ORCHESTRATION_ASSETS ?? "";
    const before = snapshot(cwd);
    assert.equal(
      runLedgerCommand("history", args, { cwd, assetsPath, env: { ...env, AO_LEDGER_CACHE: "1" } })
        .status,
      "defer",
    );
    assert.deepEqual(snapshot(cwd), before);
    for (const path of [join(cwd, "ledger.jsonl"), assetsPath]) {
      writeFileSync(path, Buffer.from([0xff, 0x0a]));
      const damaged = snapshot(cwd);
      assert.equal(runLedgerCommand("history", args, { cwd, assetsPath, env }).status, "defer");
      assert.deepEqual(snapshot(cwd), damaged);
    }
  });
});
