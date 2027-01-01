import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { of, write } from "../outcomes/synthetic.test.ts";
import { runLedgerCommand } from "./entry.ts";

const ORCH = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const NOW = "2026-12-10T00:00:00Z";
const PAIR = "model-a,model-b";
const turns = ["model-a", "model-b"].flatMap((model, index) => {
  const fields = {
    provider: "pool-a",
    model,
    effort: "high",
    role: "implementer",
    ref: `item-${index}`,
    run_id: `run-${index}`,
    complexity: "standard",
    risk: "high",
  };
  return [
    of("select", "01T10:00:00", fields),
    of("complete", "01T10:00:07", { ...fields, outcome: "ok" }),
  ];
});

/** Run `history` through Python and the engine on one ledger; return both. */
function both(args: string[]) {
  const base = mkdtempSync(join(tmpdir(), "history-compare-repeat-"));
  try {
    const cwd = write(base, 0, turns);
    const assetsPath = join(cwd, "assets.yaml");
    const env = {
      HOME: cwd,
      LANG: "C.UTF-8",
      PATH: process.env.PATH ?? "",
      PYTHONDONTWRITEBYTECODE: "1",
      AO_LEDGER_CACHE: "0",
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
    };
    const python = spawnSync(
      "python3",
      ["-I", decodeURIComponent(ORCH.pathname), "history", ...args],
      {
        cwd,
        env: { ...env, _AO_HANDED_OFF: "1" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    const engine = runLedgerCommand("history", Object.freeze(args.slice()), {
      cwd,
      assetsPath,
      env,
    });
    return { python, engine };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

await test("history comparison keeps the last value of repeated flags, as Python does", () => {
  const { python, engine } = both([
    "--compare=model-a,missing",
    `--compare=${PAIR}`,
    "--since=2026-12-11T00:00:00Z",
    "--since",
    "2026-12-01T00:00:00Z",
    "--complexity=hard",
    "--complexity",
    "standard",
    "--risk=low",
    "--risk=high",
    "--now=2026-11-01T00:00:00Z",
    "--now",
    NOW,
  ]);
  assert.equal(python.status, 0, python.stderr);
  assert.deepEqual(engine, {
    status: "handled",
    exitCode: 0,
    stdout: python.stdout,
    stderr: python.stderr,
  });
});

await test("history comparison defers a bad choice that a later repeat replaces", () => {
  for (const [flag, value, good] of [
    ["--complexity", "small", "hard"],
    ["--risk", "urgent", "high"],
  ] as const) {
    const { python, engine } = both(["--compare", PAIR, "--now", NOW, flag, value, flag, good]);
    assert.equal(engine.status, "defer");
    assert.equal(python.status, 2);
    assert.equal(python.stdout, "");
    assert.ok(python.stderr.includes(`argument ${flag}: invalid choice: '${value}'`));
  }
});
