import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "./entry.ts";

const python = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const now = ["--now", "2026-01-02T12:00:00Z"];
const rows = [
  { event: "select", repo: "app", ref: "item-1", ts: "2026-01-02T10:00:00Z" },
  { event: "retro", repo: "app", ts: "2026-01-02T11:00:00Z" },
]
  .map((row) => JSON.stringify(row) + "\n")
  .join("");

function exercise(explicit: boolean, clock: boolean, warning: boolean, oracle: boolean): void {
  const box = mkdtempSync(join(tmpdir(), "ledger-flags-"));
  try {
    const home = join(box, "home");
    const other = join(box, "other");
    mkdirSync(home);
    mkdirSync(other);
    const assetsPath = join(home, "assets.yaml");
    writeFileSync(
      assetsPath,
      `providers:\n  - id: example\n    models: [model-a]\n${warning ? "    tpm_limit: 0\n" : ""}preferences:\n  ledger:\n    rotate_bytes: 0\n`,
    );
    const ledger = join(explicit ? other : home, explicit ? "custom.jsonl" : "ledger.jsonl");
    writeFileSync(ledger, rows);
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const args = [...(explicit ? ["--ledger", ledger] : []), ...(clock ? now : [])];
    const before = [
      readdirSync(home).join(),
      readdirSync(other).join(),
      readFileSync(ledger, "utf8"),
    ];
    const result = runLedgerCommand("ledger-check", args, { cwd: box, assetsPath, env });
    assert.deepEqual(
      [readdirSync(home).join(), readdirSync(other).join(), readFileSync(ledger, "utf8")],
      before,
    );
    if (warning) {
      assert.equal(result.status, "defer");
      return;
    }
    assert.equal(result.status, "handled", JSON.stringify(result));
    if (result.status !== "handled") return;
    assert.match(result.stdout, /select\(s\) without complete/);
    if (oracle) {
      const expected = spawnSync(
        "python3",
        ["-I", "-B", python.pathname, "ledger-check", ...args],
        { cwd: box, env, encoding: "utf8" },
      );
      assert.deepEqual(
        [result.exitCode, result.stdout, result.stderr],
        [expected.status, expected.stdout, expected.stderr],
      );
    }
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

for (const explicit of [false, true])
  for (const clock of [false, true]) {
    test(`ledger-check answers with explicit=${explicit} and now=${clock}`, () =>
      exercise(explicit, clock, false, false));
    test(`ledger-check matches Python with explicit=${explicit} and now=${clock}`, () =>
      exercise(explicit, clock, false, true));
    test(`ledger-check defers warning-prone providers with explicit=${explicit} and now=${clock}`, () =>
      exercise(explicit, clock, true, false));
  }

test("ledger-check answers for a provider when the default ledger is absent", () => {
  const home = mkdtempSync(join(tmpdir(), "ledger-empty-"));
  try {
    const assetsPath = join(home, "assets.yaml");
    writeFileSync(assetsPath, "providers:\n  - id: example\n    models: [model-a]\n");
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const result = runLedgerCommand("ledger-check", now, { cwd: home, assetsPath, env });
    assert.deepEqual(result, {
      status: "handled",
      exitCode: 0,
      stdout: "ok: no ledger gaps found\n",
      stderr: "",
    });
    assert.deepEqual(readdirSync(home), ["assets.yaml"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
