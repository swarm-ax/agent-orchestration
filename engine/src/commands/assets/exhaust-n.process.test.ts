// Regression tests for K5 R2 findings N1-N4 (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust, type ExhaustEnv } from "./entry-k5.ts";
import { assetsLockPath } from "./lock.ts";

const ORCH_PY = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const SKILL_MD = new URL("../../../../skills/agent-orchestration/SKILL.md", import.meta.url)
  .pathname;
const SKILL_VERSION =
  readFileSync(SKILL_MD, "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.slice('  version: "'.length)
    .replace('"', "") ?? "";
if (SKILL_VERSION === "") throw new Error("metadata.version not found in SKILL.md");
const NOW = "2026-12-25T10:00:00+00:00";
const HOST_ID = "0123456789abcdef0123456789abcdef";
const BASE = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: claude
    status: ok
`;
const AG = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: custom-ag
    status: exhausted
    probe:
      kind: antigravity
    groups:
      - name: flash-pool
        models: [gemini-flash]
        status: exhausted
        exhausted_until: 2026-12-25
      - name: pro-pool
        models: [gemini-pro]
        status: ok
`;

function sandbox(yaml: string) {
  const root = mkdtempSync(join(tmpdir(), "ao-k5-n-"));
  const home = join(root, "home");
  const cfg = join(home, ".config", "agent-orchestration");
  const st = join(home, ".local", "state", "agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(st, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  writeFileSync(assets, yaml, "utf8");
  writeFileSync(join(st, "host-id"), `${HOST_ID}\n`, "utf8");
  const env = (extra: Record<string, string | undefined> = {}): ExhaustEnv => ({
    cwd: root,
    assetsPath: assets,
    skillVersion: SKILL_VERSION,
    durable: false,
    env: {
      HOME: home,
      XDG_STATE_HOME: join(home, ".local", "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_HOST_ID: HOST_ID,
      TZ: "UTC",
      PATH: process.env.PATH,
      ...extra,
    },
  });
  return {
    root,
    home,
    assets,
    ledger,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

await test("N1 repo_aliases resolves ledger repo matching Python", () => {
  const y = `${BASE}preferences:\n  ledger:\n    repo_aliases:\n      demo: other\n`;
  const [py, ts] = [sandbox(y), sandbox(y)];
  try {
    const argv = ["claude", "resets in 2h", "--run-id", "n1", "--repo", "demo"];
    const p = spawnSync(
      "python3",
      [ORCH_PY, "exhaust", ...argv, "--assets", py.assets, "--now", NOW],
      {
        cwd: py.root,
        encoding: "utf8",
        env: { ...py.env().env, PATH: process.env.PATH ?? "" },
      },
    );
    resetWrite();
    const r = runExhaust([...argv, "--assets", ts.assets, "--now", NOW], ts.env());
    assert.equal(r.status, "handled");
    assert.equal(r.stdout, p.stdout);
    const pyRow = JSON.parse(readFileSync(py.ledger, "utf8").trim()) as Record<string, unknown>;
    const tsRow = JSON.parse(readFileSync(ts.ledger, "utf8").trim()) as Record<string, unknown>;
    delete pyRow.idempotency_key;
    delete tsRow.idempotency_key;
    assert.equal(tsRow.repo, "other");
    assert.deepEqual(tsRow, pyRow);
  } finally {
    py.cleanup();
    ts.cleanup();
  }
});

await test("N2-N4 defer cleanly before lock K with zero output and no lockfile", () => {
  const cases: {
    name: string;
    yaml: string;
    argv: string[];
    extra?: Record<string, string | undefined>;
  }[] = [
    {
      name: "N2 empty --run-id",
      yaml: BASE,
      argv: ["claude", "resets in 1h", "--run-id", "", "--repo", "demo"],
    },
    {
      name: "N2 whitespace T3CODE_THREAD_ID",
      yaml: BASE,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
      extra: { T3CODE_THREAD_ID: "bad thread" },
    },
    {
      name: "N2 over-limit T3CODE_THREAD_ID",
      yaml: BASE,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
      extra: { T3CODE_THREAD_ID: "x".repeat(201) },
    },
    {
      name: "N3 malformed preferences.models",
      yaml: `${BASE}preferences:\n  models: bad\n`,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
    },
    {
      name: "N3 malformed preferences.models.avoid",
      yaml: `${BASE}preferences:\n  models:\n    avoid: [""]\n`,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
    },
    {
      name: "N4 date-only exhausted_until",
      yaml: AG,
      argv: ["custom-ag", "resets in 2h", "--group", "pro-pool", "--repo", "demo"],
    },
  ];
  for (const tc of cases) {
    const sb = sandbox(tc.yaml);
    try {
      const argv = [...tc.argv, "--assets", sb.assets, "--now", NOW];
      const before = [...argv];
      resetWrite();
      const r = runExhaust(argv, sb.env(tc.extra));
      assert.equal(r.status, "defer", tc.name);
      assert.deepEqual(argv, before, tc.name);
      assert.equal(writeGuard(["exhaust"]), undefined, tc.name);
      assert.equal(existsSync(assetsLockPath(sb.assets)), false, tc.name);
      assert.equal(readFileSync(sb.assets, "utf8"), tc.yaml, tc.name);
    } finally {
      sb.cleanup();
    }
  }
});
