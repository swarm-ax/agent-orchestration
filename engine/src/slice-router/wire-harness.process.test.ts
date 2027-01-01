import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { PORTED_COMMANDS } from "./router.ts";
import { allowsPrefix, invocation } from "./wire-root.ts";

const cli = testCliEntry();
const launcher = pythonRegex(String.raw`(?:orch\.py|scripts/orch)\s+`);
const admitted = PORTED_COMMANDS.filter((name) =>
  allowsPrefix(invocation(["--harness=demo", name], {})),
);
const scores =
  "--size 2 --uncertainty 1 --deps 2 --consequences 1 --verification 1 --coordination 2";
type Example = [args: string, code: number, expected: string, policy?: string, assets?: string];

// Answer the supported forms. Only surface can record a gate. Unsupported forms and keys
// defer before dispatch or writes. Usage headers are parser labels, not commands to run.
const cases: Record<string, Example[]> = {
  classify: [
    [scores, 0, "complexity:"],
    ["--size 9", 2, "invalid choice"],
  ],
  severity: [["", 0, "P0:"]],
  probe: [
    [
      "--available=manual:m --provider=manual",
      0,
      "action: no provider was probed",
      "",
      "version: 1\nproviders:\n  - id: manual",
    ],
  ],
  surface: [
    ["--phases 1", 0, "delegate as subagent"],
    ["--owner-steers", 3, "ask the owner"],
    ["--owner-steers --approved", 0, "orch.py --harness demo launch <spec>"],
  ],
  policy: [
    ["--review-required yes", 0, "PUBLISH_MODE:"],
    ["--check", 1, "orch.py --harness demo policy --check", "Publish-mode: now"],
    [
      "--check",
      1,
      "orch.py --harness demo check --assets",
      "",
      "preferences: {retro: {default_lane: null}}",
    ],
    ["--context-tokens 1", 0, "orch.py --harness demo policy --check", "Context: invalid"],
    [
      "--context-tokens 1",
      0,
      "orch.py --harness demo check",
      "",
      "preferences: {context: {refresh_percent: 110}}",
    ],
    ["--unknown-option", 2, "orch.py --harness demo policy --help"],
  ],
};

await test("every admitted command has examples", () => {
  assert.deepEqual(new Set(admitted), new Set(Object.keys(cases)));
});

function run(home: string, args: string[], policy = "", assets = "") {
  const path = join(home, "assets.yaml");
  writeFileSync(path, assets + "\n");
  writeFileSync(
    join(home, "AGENTS.md"),
    "## Orchestration\n- " + (policy || "Repo-name: demo") + "\n",
  );
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: home,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      AO_ENGINE: "ts",
      AO_ALLOW_PYTHON: "0",
      AGENT_ORCHESTRATION_ASSETS: path,
    },
  });
  assert.ifError(result.error);
  return { code: result.status, text: result.stdout + result.stderr };
}

for (const [command, examples] of Object.entries(cases)) {
  for (const [args, code, expected, policy, assets] of examples) {
    await test("prefixed " + command + " " + args + " prints " + expected, (t) => {
      const home = mkdtempSync(join(tmpdir(), "prefix-"));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const result = run(
        home,
        ["--harness=demo", command, ...args.split(" ").filter(Boolean)],
        policy,
        assets,
      );
      assert.equal(result.code, code, result.text);
      assert.ok(result.text.includes(expected), result.text);
      for (const line of result.text.split("\n")) {
        if (line.startsWith("usage: ") || line.startsWith("orch.py " + command + ": error:"))
          continue;
        for (const suffix of line.split(launcher).slice(1))
          assert.ok(suffix.startsWith("--harness demo "), line);
      }
    });
  }
}

await test("quoted prefixes apply to suggestions only, never to user text", (t) => {
  const home = mkdtempSync(join(tmpdir(), "prefix-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const data = "action: run orch.py select --ref example";
  const scale =
    "preferences:\n  severity_scale:\n" +
    [0, 1, 2, 3, 4].map((n) => "    P" + n + ': "' + data + '"').join("\n");
  assert.ok(run(home, ["--harness=demo", "severity"], "", scale).text.includes("P0: " + data));
  const action = run(home, ["--har", "a b", "surface", "--owner-steers", "--approved"]);
  assert.ok(action.text.includes("orch.py --harness 'a b' launch"), action.text);
});
