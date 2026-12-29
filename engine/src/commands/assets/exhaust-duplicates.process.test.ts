// Differential tests for PR 1/3 of #3235: duplicate provider IDs and Python repr() quoting.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust, type ExhaustEnv } from "./entry-k5.ts";
import { assetsLockPath } from "./lock.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

const ORCH_PY = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const SKILL_MD = new URL("../../../../skills/agent-orchestration/SKILL.md", import.meta.url)
  .pathname;
const NOW = "2026-12-25T10:00:00+00:00";
const HOST_ID = "0123456789abcdef0123456789abcdef";
const SKILL_VERSION =
  readFileSync(SKILL_MD, "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.slice('  version: "'.length)
    .replace('"', "") ?? "";
if (SKILL_VERSION === "") throw new Error("metadata.version not found in SKILL.md");

type Sandbox = { root: string; home: string; assets: string; ledger: string; cleanup: () => void };

function makeSandbox(assetsText: string): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "ao-3235-pr1-"));
  const home = join(root, "home");
  const cfg = join(home, ".config", "agent-orchestration");
  const st = join(home, ".local", "state", "agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(st, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  writeFileSync(assets, assetsText, "utf8");
  writeFileSync(join(st, "host-id"), `${HOST_ID}\n`, "utf8");
  return {
    root,
    home,
    assets,
    ledger,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeEnv(sb: Sandbox): ExhaustEnv {
  return {
    cwd: sb.root,
    assetsPath: sb.assets,
    skillVersion: SKILL_VERSION,
    durable: false,
    env: {
      HOME: sb.home,
      XDG_STATE_HOME: join(sb.home, ".local", "state"),
      AGENT_ORCHESTRATION_ASSETS: sb.assets,
      AO_HOST_ID: HOST_ID,
      TZ: "UTC",
      PATH: process.env.PATH,
    },
  };
}

function runPythonExhaust(
  sb: Sandbox,
  argv: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(
    "python3",
    [
      ORCH_PY,
      "exhaust",
      ...argv,
      "--assets",
      sb.assets,
      "--now",
      NOW,
      "--run-id",
      "r1",
      "--repo",
      "demo",
    ],
    { cwd: sb.root, env: makeEnv(sb).env, encoding: "utf8" },
  );
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function runNativeExhaust(sb: Sandbox, argv: readonly string[]) {
  resetWrite();
  const fullArgv = [
    ...argv,
    "--assets",
    sb.assets,
    "--now",
    NOW,
    "--run-id",
    "r1",
    "--repo",
    "demo",
  ];
  const result = runExhaust(fullArgv, makeEnv(sb));
  return { result, guard: writeGuard(["exhaust"]) };
}

const DUPLICATE_CASES: readonly {
  name: string;
  yaml: string;
  argv: readonly string[];
  repr: string;
}[] = [
  {
    name: "block pool-a / POOL-A",
    yaml: "providers:\n  - id: pool-a\n    status: ok\n  - id: POOL-A\n    status: ok\n",
    argv: ["pool-a", "resets in 2h"],
    repr: "'POOL-A'",
  },
  {
    name: "flow pool-a / POOL-A",
    yaml: "providers: [{id: pool-a}, {id: POOL-A}]\n",
    argv: ["pool-a", "resets in 2h"],
    repr: "'POOL-A'",
  },
  {
    name: "spaces pool a / POOL A",
    yaml: 'providers:\n  - id: "pool a"\n  - id: "POOL A"\n',
    argv: ["pool a", "resets in 2h"],
    repr: "'POOL A'",
  },
  {
    name: "single quote pool'a / POOL'A",
    yaml: 'providers:\n  - id: "pool\'a"\n  - id: "POOL\'A"\n',
    argv: ["pool'a", "resets in 2h"],
    repr: '"POOL\'A"',
  },
  {
    name: "backslash unquoted path\\pool / PATH\\POOL",
    yaml: "providers:\n  - id: path\\pool\n  - id: PATH\\POOL\n",
    argv: ["path\\pool", "resets in 2h"],
    repr: "'PATH\\\\POOL'",
  },
  {
    name: "backslash quoted path\\\\pool / PATH\\\\POOL",
    yaml: 'providers:\n  - id: "path\\\\pool"\n  - id: "PATH\\\\POOL"\n',
    argv: ["path\\\\pool", "resets in 2h"],
    repr: "'PATH\\\\\\\\POOL'",
  },
  {
    name: "Latin-1 café / CAFÉ",
    yaml: 'providers:\n  - id: "café"\n  - id: "CAFÉ"\n',
    argv: ["café", "resets in 2h"],
    repr: "'CAFÉ'",
  },
];

for (const tc of DUPLICATE_CASES) {
  await test(`duplicate ID matches Python: ${tc.name}`, () => {
    const pySb = makeSandbox(tc.yaml);
    const tsSb = makeSandbox(tc.yaml);
    try {
      const py = runPythonExhaust(pySb, tc.argv);
      const { result, guard } = runNativeExhaust(tsSb, tc.argv);
      assert.equal(py.status, 1, tc.name);
      assert.equal(py.stderr, "", tc.name);
      assert.equal(
        py.stdout,
        `action: duplicate canonical provider ID ${tc.repr} in assets.yaml; merge entries, keep the most restrictive state, and retry\n`,
        tc.name,
      );
      assert.equal(result.status, "handled", `${tc.name}: ${JSON.stringify(result)}`);
      assert.equal(result.exitCode, py.status, tc.name);
      assert.equal(result.stdout, py.stdout, tc.name);
      assert.equal(result.stderr, py.stderr, tc.name);
      assert.equal(guard, undefined, tc.name);
      assert.equal(existsSync(assetsLockPath(tsSb.assets)), false, tc.name);
      assert.equal(existsSync(tsSb.ledger), false, tc.name);
      assert.equal(readFileSync(tsSb.assets, "utf8"), tc.yaml, tc.name);
    } finally {
      pySb.cleanup();
      tsSb.cleanup();
    }
  });
}

const DEFER_CASES: readonly {
  name: string;
  yaml: string;
  argv: readonly string[];
  pyRc?: number;
}[] = [
  {
    name: "R3b flow policy avoid with groups",
    yaml: "providers: [{id: pool-a, policy: avoid, groups: [{name: main, window: 5h, models: [m1]}]}]\n",
    argv: ["pool-a", "resets in 2h"],
  },
  {
    name: "providers with - id: 42",
    yaml: "providers:\n  - id: 42\n  - id: pool-a\n    status: ok\n",
    argv: ["pool-a", "resets in 2h"],
    pyRc: 0,
  },
  {
    name: "providers row without id",
    yaml: "providers:\n  - status: ok\n  - id: pool-a\n    status: ok\n",
    argv: ["pool-a", "resets in 2h"],
    pyRc: 0,
  },
  {
    name: "providers as mapping",
    yaml: "providers:\n  a: 1\n",
    argv: ["pool-a", "resets in 2h"],
    pyRc: 0,
  },
  {
    name: "non-duplicate flow with capacity.patterns",
    yaml: 'providers: [{id: pool-a}]\npreferences:\n  capacity:\n    patterns: ["quota reached"]\n',
    argv: ["pool-a", "quota reached"],
  },
  {
    name: "non-duplicate flow with --group absent",
    yaml: "providers: [{id: pool-a}]\n",
    argv: ["pool-a", "resets in 2h", "--group", "absent"],
  },
  {
    name: "non-duplicate flow with aliases: 42",
    yaml: "providers: [{id: pool-a, aliases: 42}]\n",
    argv: ["pool-a", "resets in 2h"],
  },
  {
    name: "unquoted Arabic-Indic numerals ٤٢ (two rows) + pool-a",
    yaml: "providers:\n  - id: ٤٢\n  - id: ٤٢\n  - id: pool-a\n    status: ok\n",
    argv: ["pool-a", "resets in 2h"],
    pyRc: 0,
  },
  {
    name: 'quoted Arabic-Indic numerals "٤٢" / "٤٢" (non-Latin-1 > 0xff)',
    yaml: 'providers:\n  - id: "٤٢"\n  - id: "٤٢"\n',
    argv: ["pool-a", "resets in 2h"],
    pyRc: 1,
  },
  {
    name: "non-Latin-1 casefold mismatch pool-\\ua7cf / pool-\\ua7ce",
    yaml: "providers:\n  - id: pool-\ua7cf\n  - id: pool-\ua7ce\n",
    argv: ["pool-\ua7cf", "resets in 2h"],
    pyRc: 0,
  },
  {
    name: "non-Latin-1 repr escape pool-\\ua7ce / POOL-\\ua7ce",
    yaml: "providers:\n  - id: pool-\ua7ce\n  - id: POOL-\ua7ce\n",
    argv: ["pool-\ua7ce", "resets in 2h"],
    pyRc: 1,
  },
];

for (const tc of DEFER_CASES) {
  await test(`defers cleanly without rewrite-block advice: ${tc.name}`, () => {
    const tsSb = makeSandbox(tc.yaml);
    try {
      const { result, guard } = runNativeExhaust(tsSb, tc.argv);
      assert.equal(result.status, "defer", `${tc.name}: ${JSON.stringify(result)}`);
      assert.equal(guard, undefined, tc.name);
      assert.equal(existsSync(assetsLockPath(tsSb.assets)), false, tc.name);
      assert.equal(existsSync(tsSb.ledger), false, tc.name);
      assert.equal(readFileSync(tsSb.assets, "utf8"), tc.yaml, tc.name);
    } finally {
      tsSb.cleanup();
    }
    if (tc.pyRc !== undefined) {
      const pySb = makeSandbox(tc.yaml);
      try {
        const py = runPythonExhaust(pySb, tc.argv);
        assert.equal(py.status, tc.pyRc, tc.name);
      } finally {
        pySb.cleanup();
      }
    }
  });
}

await test("duplicate introduced under lock returns Python diagnostic with zero writes", () => {
  const initial = "providers:\n  - id: pool-a\n    status: ok\n";
  const mutated = "providers:\n  - id: pool-a\n    status: ok\n  - id: POOL-A\n    status: ok\n";
  const sb = makeSandbox(initial);
  try {
    const baseOps = nodeAssetsFileOps();
    let injected = false;
    const ops = {
      ...baseOps,
      readFile: (path: string) => {
        if (!injected && path === sb.assets) {
          injected = true;
          writeFileSync(sb.assets, mutated, "utf8");
        }
        return baseOps.readFile(path);
      },
    };
    resetWrite();
    const result = runExhaust(
      [
        "pool-a",
        "resets in 2h",
        "--assets",
        sb.assets,
        "--now",
        NOW,
        "--run-id",
        "r1",
        "--repo",
        "demo",
      ],
      makeEnv(sb),
      { ops },
    );
    const guard = writeGuard(["exhaust"]);
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 1);
    assert.equal(
      result.stdout,
      "action: duplicate canonical provider ID 'POOL-A' in assets.yaml; merge entries, keep the most restrictive state, and retry\n",
    );
    assert.equal(result.stderr, "");
    assert.equal(guard, undefined);
    assert.equal(existsSync(sb.ledger), false);
    assert.equal(readFileSync(sb.assets, "utf8"), mutated);
  } finally {
    sb.cleanup();
  }
});
