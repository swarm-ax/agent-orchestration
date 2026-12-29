import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { Row } from "../outcomes/entry.ts";
import { ledger, of, write } from "../outcomes/synthetic.test.ts";
import { runLedgerCommand } from "./entry.ts";

const ORCH = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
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
const usage = (run: string, source: string, observed: string, input: number, output: number): Row =>
  of("usage", observed, {
    role: "implementer",
    source,
    run_key: createHash("sha256").update(`["${source}", "${run}"]`).digest("hex"),
    usage: {
      input_tokens: { value: input, provenance: "observed" },
      output_tokens: { value: output, provenance: "observed" },
    },
  });
const measured = [
  ...turn(1, "model-a"),
  ...turn(2, "model-a"),
  ...turn(3, "model-b", {}, "01T10:00:07.499999"),
  usage("run-1", "manual", "01T10:03:00", 102, 7),
  usage("run-1", "t3", "01T10:03:00", 999, 9),
  usage("run-1", "manual", "01T09:59:59", 999, 9),
  usage("run-1", "manual", "11T10:03:00", 999, 9),
  usage("run-2", "manual", "01T10:03:00", 105, 7),
];
const many = ["trivial", "standard", "hard", "frontier"].flatMap((complexity, index) =>
  ["low", "medium", "high"].flatMap((risk, offset) =>
    [0, 1].flatMap((arm) =>
      turn(10 * index + 2 * offset + arm, arm ? "model-b" : "model-a", { complexity, risk }),
    ),
  ),
);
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
  [
    "repeated flags keep the last value",
    "model-a,missing",
    shared,
    [
      `--compare=${PAIR}`,
      "--since=2026-12-11T00:00:00Z",
      "--since",
      "2026-12-01T00:00:00Z",
      "--complexity=hard",
      "--complexity",
      "standard",
      "--risk=low",
      "--risk=high",
      "--now",
      NOW,
    ],
  ],
  ["weighted strata, ties and coverage", PAIR, shared],
  ["multiple review rounds", PAIR, reviewed],
  [
    "distinct providers",
    "pool-a:model-a,pool-b:model-a",
    [...shared, ...turn(9, "model-a", { provider: "pool-b" })],
  ],
  ["qualified overlap is case sensitive for providers", "POOL-A:model-a,pool-a:model-a", shared],
  ["capped stratum details", PAIR, many],
  ["token coverage and half-cent wall ties", PAIR, measured],
  [
    "stalled wall bounds",
    PAIR,
    [
      ...turn(1, "model-a").slice(0, 1),
      of("complete", "01T10:01:00", {
        ...rung("model-a"),
        ref: "item-1",
        run_id: "run-1",
        outcome: "stall",
      }),
    ],
  ],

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
  return spawnSync("python3", ["-I", decodeURIComponent(ORCH.pathname), "history", ...args], {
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
      // A later valid repeat does not excuse the bad one.
      const good = flag === "--risk" ? "high" : "hard";
      const args = ["--compare", PAIR, "--now", NOW, flag, value, flag, good];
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

await test("history comparison uses the wall clock and leaves Python's cache untouched", () => {
  inBox(shared, (cwd, env) => {
    const args = ["--compare", PAIR];
    const assetsPath = env.AGENT_ORCHESTRATION_ASSETS ?? "";
    const cached = { ...env, AO_LEDGER_CACHE: "1" };
    const before = snapshot(cwd);
    const actual = runLedgerCommand("history", args, { cwd, assetsPath, env: cached });
    assert.deepEqual(snapshot(cwd), before);
    const expected = oracle(cwd, cached, args);
    assert.equal(expected.status, 0, expected.stderr);
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: expected.status,
      stdout: expected.stdout,
      stderr: expected.stderr,
    });
    const warm = snapshot(cwd);
    assert.deepEqual(
      warm.filter((entry) => !before.includes(entry)).map((entry) => entry.split(":")[0]),
      ["ledger.jsonl.compare-cache.json"],
    );
    assert.deepEqual(runLedgerCommand("history", args, { cwd, assetsPath, env: cached }), {
      status: "defer",
      reason: "compare cache needs Python",
    });
    assert.deepEqual(runLedgerCommand("history", args, { cwd, assetsPath, env }), actual);
    assert.deepEqual(snapshot(cwd), warm);
  });
});

await test("history comparison defers evidence after its implicit clock cutoff", () => {
  inBox(
    [of("complete", "01T10:00:00", { ...rung("model-a"), ts: "2090-01-01T00:00:00Z" })],
    (cwd, env) => {
      const assetsPath = env.AGENT_ORCHESTRATION_ASSETS ?? "";
      const before = snapshot(cwd);
      assert.deepEqual(runLedgerCommand("history", ["--compare", PAIR], { cwd, assetsPath, env }), {
        status: "defer",
        reason: "comparison wall clock needs Python",
      });
      assert.deepEqual(snapshot(cwd), before);
    },
  );
});

await test("history comparison leaves corrupt text to Python", () => {
  inBox(shared, (cwd, env) => {
    const args = Object.freeze(["--compare", PAIR, "--now", NOW]);
    const assetsPath = env.AGENT_ORCHESTRATION_ASSETS ?? "";
    for (const path of [join(cwd, "ledger.jsonl"), assetsPath]) {
      writeFileSync(path, Buffer.from([0xff, 0x0a]));
      const damaged = snapshot(cwd);
      assert.equal(runLedgerCommand("history", args, { cwd, assetsPath, env }).status, "defer");
      assert.deepEqual(snapshot(cwd), damaged);
    }
  });
});

await test("history comparison joins model and repository aliases across an archive", () => {
  inBox(reviewed.slice(2), (cwd, env) => {
    const assetsPath = env.AGENT_ORCHESTRATION_ASSETS ?? "";
    writeFileSync(
      assetsPath,
      "preferences:\n  ledger:\n    repo_aliases: {orchard-old: orchard}\n",
    );
    const archived =
      reviewed
        .slice(0, 2)
        .map((row) => JSON.stringify({ ...row, repo: "orchard-old" }))
        .join("\n") + "\n";
    writeFileSync(join(cwd, "ledger.jsonl.archive-0000000000000001"), archived);
    writeFileSync(
      join(cwd, "catalog.local.yaml"),
      "models:\n  - id: model-a\n    aliases: [first-model]\n",
    );
    const args = ["--compare=first-model,model-b", "--now", NOW];
    const before = snapshot(cwd);
    const expected = oracle(cwd, env, args);
    assert.equal(expected.status, 0, expected.stderr);
    assert.ok(expected.stdout.includes("unknown first-model: recorded 1"));
    assert.ok(expected.stdout.includes("median wall min 2.00"), expected.stdout);
    assert.deepEqual(
      runLedgerCommand("history", args, {
        cwd,
        assetsPath,
        env,
      }),
      {
        status: "handled",
        exitCode: 0,
        stdout: expected.stdout,
        stderr: expected.stderr,
      },
    );
    assert.deepEqual(snapshot(cwd), before);
  });
});
