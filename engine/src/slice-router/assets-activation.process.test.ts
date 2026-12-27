import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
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
    AO_HOST_ID: "0123456789abcdef0123456789abcdef",
  };
  const route = { assets: {}, env, nativeAvailable: false, nodeAvailable: true };
  return { home, assets, env, ctx: { cwd: home, route } };
}

const cases: [string, string[], number][] = [
  ["probe", ["--init"], 0],
  ["probe", ["--capabilities"], 0],
  ["probe", ["--provider", "alpha"], 0],
  ["exhaust", ["alpha", "limit", "--run-id", "fixed"], 0],
  ["failure", ["boom", "--ref", "x", "--role", "implementer", "--dry-run"], 0],
  ["failure", ["boom", "--ref", "x", "--role", "implementer"], 0],
  ["failure", ["boom", "--ref", "x"], 1],
  ["followups", [], 0],
  ["followups", ["--add"], 1],
  ["followups", ["--add", "--ref", "x", "--kind", "resume", "--needs", "T3"], 0],
];

for (const [command, args, code] of cases) {
  void test(`${command} ${args.join(" ")} matches Python on a local fixture`, (t) => {
    const { home, assets, env, ctx } = fixture(t);
    const argv = [...args, "--now", now];
    const seed = () => {
      if (!args.includes("--init"))
        fs.writeFileSync(assets, empty + "  - id: alpha\n    status: ok\n");
      if (command === "failure" || command === "exhaust") {
        execFileSync("git", ["init", "-q"], { env });
        fs.mkdirSync(".agents");
        fs.writeFileSync(".agents/orchestration.md", "# Orchestration\n\n- Repo-name: orchard\n");
      }
    };
    const files = () => ({
      assets: fs.readFileSync(assets, "utf8"),
      ledger: fs.existsSync("ledger.jsonl")
        ? fs
            .readFileSync("ledger.jsonl", "utf8")
            .trim()
            .split("\n")
            .map((line) => {
              const { idempotency_key: key, ...row } = JSON.parse(line) as Record<string, unknown>;
              assert.match(String(key), pythonRegex("^[a-f0-9]{32}$"));
              return row;
            })
        : undefined,
    });
    seed();
    const expected = spawnSync("python3", ["-B", oracle, command, ...argv], {
      env: { ...env, AO_ENGINE: "python" },
      encoding: "utf8",
    });
    assert.equal(expected.status, code, expected.stderr + expected.stdout);
    const before = files();
    for (const file of fs.readdirSync(home)) fs.rmSync(join(home, file), { recursive: true });
    seed();
    assert.deepEqual(dispatchSliceC(command, argv, ctx), {
      status: "handled",
      exitCode: expected.status,
      stdout: expected.stdout,
      stderr: expected.stderr,
    });
    assert.deepEqual(files(), before);
  });
}

void test("probe and asset writers defer unsupported forms before any lock or write", (t) => {
  const { home, assets, ctx } = fixture(t);
  fs.writeFileSync(assets, empty + "  - id: claude\n");
  fs.writeFileSync(join(home, "ledger.jsonl"), "{}\n");
  const initial = tree(home);
  const deferrals: [string, string[], string][] = [
    ["exhaust", ["alpha", "limit", "--unknown"], "flag --unknown"],
    ["failure", ["boom", "--ref", "x", "--unknown"], "unsupported flag --unknown"],
    ["followups", ["--unknown"], "unsupported flag --unknown"],
    ["probe", ["--available", "alpha"], "probe --available needs discovery"],
    ["probe", ["--capabilities", "--fresh"], "probe option needs argparse or the Python probe"],
    ["probe", ["--fresh"], "sampler 'claude'"],
  ];
  for (const [command, argv, reason] of deferrals) {
    const result = guardDefer([command, ...argv], () => dispatchSliceC(command, argv, ctx));
    assert.deepEqual(result, { status: "defer", reason });
    assert.deepEqual(tree(home), initial);
  }
});
