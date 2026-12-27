import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { dispatchSliceC } from "./entry.ts";
import { guardDefer, tree } from "./host-shape/tree.ts";

const oracle = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const now = "2026-12-25T12:00:00+00:00";
const empty = "version: 1\nproviders:\n";

function fixture(t: TestContext) {
  const cwd = process.cwd();
  const home = fs.mkdtempSync(join(tmpdir(), "assets-route-"));
  process.chdir(home);
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const assets = join(home, "assets.yaml");
  const env = {
    HOME: home,
    PATH: "/usr/bin:/bin",
    TMPDIR: home,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_LEDGER_CACHE: "0",
    AO_ENGINE: "ts",
  };
  const route = { assets: {}, env, nativeAvailable: false, nodeAvailable: true };
  return { home, assets, env, ctx: { cwd: home, route } };
}

for (const args of [["--init"], ["--capabilities"], ["--provider", "alpha"]]) {
  void test(`probe ${args.join(" ")} matches Python on a local fixture`, (t) => {
    const { home, assets, env, ctx } = fixture(t);
    const argv = [...args, "--now", now];
    const seed = () => {
      if (!args.includes("--init")) fs.writeFileSync(assets, empty + "  - id: alpha\n");
    };
    seed();
    const expected = spawnSync("python3", ["-B", oracle, "probe", ...argv], {
      env: { ...env, AO_ENGINE: "python" },
      encoding: "utf8",
    });
    assert.equal(expected.status, 0, expected.stderr);
    const bytes = fs.readFileSync(assets);
    for (const file of fs.readdirSync(home)) fs.rmSync(join(home, file), { recursive: true });
    seed();
    assert.deepEqual(dispatchSliceC("probe", argv, ctx), {
      status: "handled",
      exitCode: expected.status,
      stdout: expected.stdout,
      stderr: expected.stderr,
    });
    assert.deepEqual(fs.readFileSync(assets), bytes);
  });
}

void test("probe and asset writers defer unsupported forms before any lock or write", (t) => {
  const { home, assets, ctx } = fixture(t);
  fs.writeFileSync(assets, empty + "  - id: claude\n");
  fs.writeFileSync(join(home, "ledger.jsonl"), "{}\n");
  const initial = tree(home);
  const cases: [string, string[], string][] = [
    ["exhaust", ["alpha", "limit", "--unknown"], "flag --unknown"],
    ["failure", ["boom", "--ref", "x", "--unknown"], "unsupported flag --unknown"],
    ["followups", ["--unknown"], "unsupported flag --unknown"],
    ["probe", ["--available", "alpha"], "flag"],
    ["probe", ["--capabilities", "--fresh"], "probe option needs argparse or the Python probe"],
    ["probe", ["--fresh"], "sampler 'claude'"],
  ];
  for (const [command, argv, reason] of cases) {
    const result = guardDefer([command, ...argv], () => dispatchSliceC(command, argv, ctx));
    assert.deepEqual(result, { status: "defer", reason });
    assert.deepEqual(tree(home), initial);
  }
});
