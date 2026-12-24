// Differential parity of the two host reads that decide `check`: the policy's path globs and the
// checkout whose engine sources Python looks for.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";

import { runOpsCommand } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const skill = join(root, "skills/agent-orchestration");
const orch = join(skill, "scripts/orch.py");
const example = join(skill, "assets/assets.example.yaml");

function both(dir: string, args: string[], env: Record<string, string>, script = orch) {
  const full = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin", ...env };
  const run = spawnSync("python3", ["-I", script, "check", ...args], {
    cwd: dir,
    env: full,
    encoding: "utf8",
    timeout: 30_000,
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
    check(both(dir, ["--assets", example], {}));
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
  "High risk: \u00a0.",
  "High risk: src/**; \u00a0.",
  "Review-skip: docs -> .",
  "Review-skip: docs ->.",
  "Review-skip: docs -> a//b",
  "Prod: a[^b]",
  'Retro lanes: {".": "direct"}',
  'Retro lanes: {"\\u002e": "direct"}',
  'Retro lanes: {"a/\\u002e": "direct"}',
  'Retro lanes: {"a\\/\\/b": "direct"}',
  'Retro lanes: {"\\u0021a": "direct"}',
  'Retro lanes: {".": "direct", "x": NaN}',
  "Review-skip: docs ->",
  "Review-skip: docs -> docs/**; lint ->",
  'Retro lanes: {"": "direct"}',
];

for (const line of REJECTED) {
  await test(`check defers the glob Python rejects: ${JSON.stringify(line)}`, () => {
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

// Python reports nothing for these; the port does not model their shape.
const UNMODELLED = [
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

for (const line of UNMODELLED) {
  await test(`check defers an unmodelled glob shape: ${line}`, () => {
    policy(line, ({ python, port }) => {
      assert.equal(python.exitCode, 0, python.stdout);
      assert.equal(port.status, "defer", JSON.stringify(port));
    });
  });
}

await test("an active engine answers only for the launcher's own checkout", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-installed-"));
  try {
    const installed = join(dir, "installed");
    cpSync(skill, installed, { recursive: true });
    symlinkSync(skill, join(dir, "linked"));
    const copy = join(installed, "scripts/orch.py");
    const alias = join(dir, "linked/scripts/orch.py");
    const hybrid = join(dir, "a.yaml");
    writeFileSync(hybrid, "preferences:\n  runtime:\n    engine: hybrid\n");

    const own = both(dir, ["--assets", hybrid], { AO_PYTHON_CLI: alias }, alias);
    assert.deepEqual(own.port, own.python);

    const other = both(dir, ["--assets", hybrid], { AO_PYTHON_CLI: copy }, copy);
    assert.ok(other.python.stdout.includes("source unavailable"), other.python.stdout);
    assert.equal(other.port.status, "defer", JSON.stringify(other.port));

    const loose = both(dir, ["--assets", hybrid], {
      AO_PYTHON_CLI: relative(process.cwd(), orch),
    });
    assert.equal(loose.port.status, "defer", JSON.stringify(loose.port));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
