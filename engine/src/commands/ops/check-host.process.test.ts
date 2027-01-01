// Differential parity of the two host reads that decide `check`: the policy's path globs and the
// checkout whose engine sources Python looks for.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runOpsCommand } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const skill = join(root, "skills/agent-orchestration");
const orch = join(skill, "scripts/orch.py");

function both(dir: string, args: string[], env: Record<string, string>, script = orch) {
  const full = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin", ...env };
  const run = spawnSync("python3", ["-I", script, "check", ...args], {
    cwd: dir,
    env: { ...full, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  const python = {
    status: "handled",
    exitCode: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
  };
  return { python, port: runOpsCommand("check", args, { cwd: dir, env: full }) };
}

function policy(line: string, check: (answer: ReturnType<typeof both>) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "check-glob-"));
  try {
    mkdirSync(join(dir, ".agents"));
    writeFileSync(join(dir, ".agents/orchestration.md"), `- ${line}\n`);
    writeFileSync(join(dir, "assets.yaml"), "version: 1\n");
    check(both(dir, ["--assets", "assets.yaml"], {}));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const REJECTED = [
  "High risk: .",
  "High risk: src/**; .",
  "High risk: .;src/**",
  "High risk: ./.",
  "High risk: ./",
  "High risk: ./src/**",
  "High risk: src/.",
  "High risk: src/./a",
  "High risk: src//a",
  "High risk: !src",
  "High risk: a[!b]",
  "Review-skip: docs -> .",
  "Review-skip: docs ->.",
  "Review-skip: docs -> a//b",
  "Prod: a[^b]",
  'Retro lanes: {".": "direct"}',
  'Retro lanes: {"a\\/\\/b": "direct"}',
  'Retro lanes: {".": "direct", "x": NaN}',
  "Review-skip: docs ->",
  "Review-skip: docs -> docs/**; lint ->",
  'Retro lanes: {"": "direct"}',
  'Retro lanes: {"\\u002e": "direct"}',
  'Retro lanes: {"a/\\u002e": "direct"}',
  'Retro lanes: {"\\u0021a": "direct"}',
];

for (const line of REJECTED) {
  await test(`check reports the glob Python rejects: ${line}`, () => {
    policy(line, ({ python, port }) => {
      assert.equal(python.exitCode, 1, python.stdout);
      assert.deepEqual(port, python);
    });
  });
}

// Characters that some Python reads another way.
const UNSETTLED = ["High risk: \u00a0.", "High risk: src/**; \u00a0."];

for (const line of UNSETTLED) {
  await test(`check defers unsettled text: ${JSON.stringify(line)}`, () => {
    policy(line, ({ python, port }) => {
      assert.equal(python.exitCode, 1, python.stdout);
      assert.equal(port.status, "defer", JSON.stringify(port));
    });
  });
}

const ACCEPTED = [
  "High risk: src/**; .github/**; *.md; tools/a_b-?.json; docs/",
  "High risk: source:policy/risky.txt; class:release publishing;",
  "Review-skip: claude -> docs/**; codex_api/x -> *.md",
  "Prod: apps/**; scripts/deploy.sh",
  'Retro lanes: {"default": "reviewed-pr", ".github/**": "owner-decision"}',
];

// `check` leaves what is wrong with these to `policy`.
const QUIET = [
  "High risk: /src",
  "High risk: a/../b",
  "High risk: class:risk (auth)",
  "High risk: `a;b`",
  "High risk: a, b",
  "Review-skip: docs/**",
  "Review-skip: docs -> a b",
  "Prod: a[b]",
  "Prod: café",
  "Retro lanes: []",
  'Retro lanes: {"a b": "direct"}',
  'Retro lanes: {"x": NaN}',
];

for (const line of ACCEPTED) {
  await test(`check answers a modelled glob shape: ${line}`, () => {
    policy(line, ({ python, port }) => assert.deepEqual(port, python));
  });
}

for (const line of QUIET) {
  await test(`check passes over a glob field: ${line}`, () => {
    policy(line, ({ python, port }) => {
      assert.equal(python.exitCode, 0, python.stdout);
      assert.deepEqual(port, python);
    });
  });
}

await test("a launcher run answers an active engine with no source note", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-installed-"));
  try {
    const installed = join(dir, "installed");
    cpSync(skill, installed, { recursive: true });
    const copy = join(installed, "scripts/orch.py");
    for (const engine of ["hybrid", "ts"]) {
      const assets = join(dir, `${engine}.yaml`);
      writeFileSync(assets, `preferences:\n  runtime:\n    engine: ${engine}\n`);
      const run = both(dir, ["--assets", assets], { AO_PYTHON_CLI: copy }, copy);
      assert.ok(!run.python.stdout.includes("note: Node"), run.python.stdout);
      assert.deepEqual(run.port, run.python);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
