import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { loadGovernanceArchives, persistGovernanceSummaries } from "../host/ledger-cache.ts";
import { of, write } from "../outcomes/synthetic.test.ts";
import { runLedgerCommand } from "./entry.ts";

const oracle = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const args = Object.freeze(["--calibration", "--check", "--now", "2026-12-10T00:00:00Z"]);
const fields = {
  role: "implementer",
  model: "model-a",
  provider: "pool",
  effort: "high",
  complexity: "standard",
  risk: "low",
};
const archive = JSON.stringify(of("select", "01T10:00:00", fields)) + "\n";
const active = of("complete", "01T11:00:00", { ...fields, outcome: "ok" });
function snapshot(dir: string) {
  return fs
    .readdirSync(dir)
    .sort()
    .map((name) => [name, fs.readFileSync(join(dir, name), "base64")]);
}
for (const mode of [
  "normal",
  "malformed",
  "nul",
  "rotate",
  "unsupported",
  "overlap",
  "retained",
  "nulKey",
]) {
  await test(`calibration archive: ${mode}`, (t) => {
    const base = fs.mkdtempSync(join(tmpdir(), "cal-archive-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const cwd = write(
      base,
      0,
      mode === "unsupported" ? [active, of("identity-correction", "02T12:00:00")] : [active],
    );
    const assetsPath = join(cwd, "assets.yaml");
    const ledger = join(cwd, "ledger.jsonl");
    const closed = ledger + ".archive-0000000000000001";
    fs.writeFileSync(
      closed,
      (mode === "nul"
        ? JSON.stringify({ ...active, note: "\0", ref: "extra" }) + "\n" + archive
        : archive) + (mode === "malformed" ? "broken\n" : ""),
    );
    if (mode === "nulKey")
      fs.appendFileSync(closed, JSON.stringify({ ...active, ["\0float"]: 1 }) + "\n");
    fs.writeFileSync(ledger + ".selection-cache.json", "untouched");
    const cache = mode === "overlap" ? cwd : join(base, "cache");
    const env = {
      HOME: base,
      XDG_CACHE_HOME: cache,
      LANG: "C.UTF-8",
      PATH: process.env.PATH ?? "",
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
    };
    const uncached = { ...env, AO_LEDGER_CACHE: "0", _AO_HANDED_OFF: "1" };
    const before = snapshot(cwd);
    const expected = spawnSync("python3", ["-I", oracle.pathname, "history", ...args], {
      cwd,
      env: uncached,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(expected.status, 0, expected.stderr);
    const result = {
      status: "handled",
      exitCode: 0,
      stdout: expected.stdout,
      stderr: expected.stderr,
    };
    const run = (variables: typeof env) =>
      runLedgerCommand("history", args, { cwd, assetsPath, env: variables });
    const later = Date.now() + 5000;
    t.mock.method(Date, "now", () => later);
    if (mode === "rotate") {
      const original = fs.openSync;
      let rotated = false;
      t.mock.method(fs, "openSync", (...a: Parameters<typeof original>) => {
        const fd = original(...a);
        if (!rotated && a[0] === closed) {
          rotated = true;
          fs.renameSync(ledger, ledger + ".archive-0000000000000002");
          fs.writeFileSync(ledger, "");
        }
        return fd;
      });
      syncBuiltinESMExports();
      try {
        assert.deepEqual(run(env), { status: "defer", reason: "ledger rotated while reading" });
        assert.ok(rotated);
        assert.ok(!fs.existsSync(cache));
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
      return;
    }
    if (mode === "nulKey") {
      assert.deepEqual(run(env), { status: "defer", reason: "escaped NUL in JSON" });
      assert.ok(!fs.existsSync(cache));
    } else if (mode !== "unsupported") {
      assert.deepEqual(run(uncached), result);
      assert.deepEqual(fs.readdirSync(base), ["0"]);
      assert.deepEqual(run(env), result);
      if (mode === "nul" || mode === "malformed" || mode === "retained") {
        const batch = loadGovernanceArchives([closed], env);
        if (mode !== "retained") assert.equal(persistGovernanceSummaries(batch.pending, env), 1);
        else {
          const dir = join(cache, "agent-orchestration", "ledger-summary");
          const file = join(dir, fs.readdirSync(dir)[0] ?? "");
          const record = JSON.parse(fs.readFileSync(file, "utf8")) as {
            data: { retainedChars: number };
          };
          record.data.retainedChars = 100_000_000;
          fs.writeFileSync(file, JSON.stringify(record));
        }
        assert.equal(loadGovernanceArchives([closed], env).hits, 1);
        assert.deepEqual(run(env), result);
      }
      if (mode === "normal") {
        const dir = join(cache, "agent-orchestration", "ledger-summary");
        const files = fs.readdirSync(dir);
        assert.equal(files.length, 1);
        const file = join(dir, files[0] ?? "");
        const stat = fs.statSync(file, { bigint: true });
        assert.deepEqual(run(env), result);
        assert.equal(fs.statSync(file, { bigint: true }).ctimeNs, stat.ctimeNs);
      }
    } else {
      assert.deepEqual(run(env), {
        status: "defer",
        reason: "identity corrections need Python",
      });
      assert.ok(!fs.existsSync(cache));
    }
    assert.deepEqual(snapshot(cwd), before);
  });
}

await test("catalog spelling defers before opening the ledger", (t) => {
  const base = fs.mkdtempSync(join(tmpdir(), "cal-spelling-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cwd = write(base, 0, [{ ...active, model: "Model_A" }]);
  const assetsPath = join(cwd, "assets.yaml");
  fs.writeFileSync(join(cwd, "catalog.local.yaml"), "models:\n  - id: Model_A\n    cost: flat\n");
  const ledger = join(cwd, "ledger.jsonl");
  const original = fs.openSync;
  let opens = 0;
  t.mock.method(fs, "openSync", (...a: Parameters<typeof original>) => {
    if (a[0] === ledger) opens++;
    return original(...a);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(runLedgerCommand("history", args, { cwd, assetsPath, env: { HOME: base } }), {
      status: "defer",
      reason: "catalog model spelling needs Python",
    });
    assert.equal(opens, 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
