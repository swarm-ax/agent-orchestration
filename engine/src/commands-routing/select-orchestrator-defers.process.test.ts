import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { fixture, pythonSelect, type Box } from "../../tooling/parity/select-journal-fixture.ts";
import { comparable, observe, type Run } from "../slice-router/host-shape/tree.ts";
import { runSelect } from "./entry.ts";

const argv = [
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--role",
  "orchestrator",
  "--coordination",
  "1",
  "--ref",
  "orchestrator-self-t-1",
];

function setup(b: Box, assetsBody?: string): void {
  b.env.env = {
    ...b.env.env,
    T3CODE_THREAD_ID: "t-1",
    _AO_HANDED_OFF: "1",
  };
  if (assetsBody !== undefined) {
    writeFileSync(join(b.root, "home", "assets.yaml"), assetsBody);
  }
}

function oracle(b: Box, args: string[]) {
  return observe(b.root, b.work, b.env.env.PATH ?? "", ["select", ...args], () => {
    const r = pythonSelect(b, args);
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  });
}

function effects(run: Run) {
  const changed = new Set([...Object.keys(run.ran.previous ?? {}), ...Object.keys(run.files)]);
  const normalized = comparable(run, true);
  return {
    ...normalized,
    files: Object.fromEntries(
      [...changed]
        .filter((name) => run.files[name] !== run.ran.previous?.[name])
        .filter((name) => normalized.files[name] !== undefined || run.files[name] === undefined)
        .map((name) => [name, normalized.files[name]]),
    ),
  };
}

const exhaustedAssets = [
  "providers:",
  "  - id: claude",
  "    status: exhausted",
  "  - id: codex",
  "    status: ok",
  "",
].join("\n");

const cases = [
  { name: "exhausted pool, no receipt", assets: exhaustedAssets, extra: [] as string[] },
  { name: "exhausted pool, auto receipt", assets: exhaustedAssets, extra: ["--run-id", "auto"] },
  {
    name: "exhausted pool, explicit run-id",
    assets: exhaustedAssets,
    extra: ["--run-id", "run-orch-excl-1"],
  },
  {
    name: "explicit run-id without exclusions",
    assets: undefined,
    extra: ["--run-id", "run-orch-explicit-1"],
  },
];

for (const { name, assets, extra } of cases)
  void test(`orchestrator self ref defer clearance: ${name}`, () => {
    const args = [...argv, ...extra];
    fixture((b) => {
      setup(b, assets);
      const got = observe(b.root, b.work, b.env.env.PATH ?? "", ["select", ...args], () => {
        const result = runSelect(args, b.env);
        assert.equal(result.kind, "handled", JSON.stringify(result));
        return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      });
      assert.equal(got.outcome.code, 0);
      fixture((ref) => {
        setup(ref, assets);
        assert.deepEqual(effects(got), effects(oracle(ref, args)));
      });
    });
  });
