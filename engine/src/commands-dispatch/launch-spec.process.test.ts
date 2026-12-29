import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";

const SPEC = `role: implementer
title: prune cherry
repo: .
brief: brief.txt
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
available: [codex:gpt-6-2-sol]
`;
const ASSETS = `version: 1
providers:
  - id: codex
    status: ok
    groups:
      - name: g
        models: [gpt-6-2-sol]
        status: ok
        used_percent: 10
        resets_at: 2030-01-02T00:00:00+00:00
`;
const ran = ["--now", "2026-11-26T12:34:56Z"];
function set(key: string, value: string): string {
  const line = `${key}: ${value}`;
  const lines = SPEC.split("\n");
  const at = lines.findIndex((item) => item.startsWith(`${key}:`));
  if (at < 0) return `${SPEC}${line}\n`;
  return lines.with(at, line).join("\n");
}

const tempName = pythonRegex("launch-spec-[A-Za-z0-9_]+", "g");
const requestId = pythonRegex(String.raw`("clientRequestId": ?")[^"]*`);

function run(command: string, args: readonly string[], spec: string, engine: string) {
  const cwd = mkdtempSync(join(tmpdir(), "launch-spec-"));
  try {
    const state = join(cwd, ".config/agent-orchestration");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "assets.yaml"), ASSETS);
    writeFileSync(join(cwd, "task.launch.yaml"), spec);
    writeFileSync(join(cwd, "brief.txt"), "GOAL: Fix parser.\nVERIFICATION: Run tests.\n");
    writeFileSync(join(cwd, "task.payload.json"), '{"clientRequestId":"old"}\n');
    const child = spawnSync(command, [...args, "task.launch.yaml", ...ran], {
      cwd,
      encoding: "utf8",
      env: {
        HOME: cwd,
        PATH: process.env.PATH,
        LANG: "C.UTF-8",
        AO_ENGINE: engine,
        AO_ALLOW_PYTHON: engine === "ts" ? "0" : "1",
        AO_LEDGER_CACHE: "0",
        _AO_HANDED_OFF: "1",
        AO_HOST_ID: "test-host",
      },
    });
    assert.ifError(child.error);
    const payload = join(cwd, "task.payload.json");
    return {
      status: child.status,
      stdout: child.stdout.replaceAll(cwd, "<cwd>").replaceAll(tempName, "<repo>"),
      stderr: child.stderr.replaceAll(cwd, "<cwd>"),
      // The request ID is random; everything else must match byte for byte.
      payload: existsSync(payload)
        ? readFileSync(payload, "utf8").replaceAll(cwd, "<cwd>").replace(requestId, "$1<id>")
        : null,
      files: readdirSync(cwd).sort(),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const cases: [name: string, spec: string, extra?: string[]][] = [
  ["decimal version one", set("version", "1.0")],
  ["decimal version two", set("version", "2.50")],
  ["negative zero version", set("version", "-0.0")],
  ["tiny version", set("version", "0.00001")],
  ["huge float version", set("version", "10000000000000000.0")],
  ["big integer version", set("version", "900719925474099312")],
  ["repeated version keeps the last number", `${SPEC}version: 2.0\nversion: 1\n`],
  ["collection version", set("version", "{ a: [1.0, true, null, x] }")],
  ["list role", set("role", "[implementer, 1.5]")],
  ["float rubric", SPEC.replace("size: 1,", "size: 1.0,")],
  ["float caps", set("caps", "{ max_escalations: 1.0, max_children_per_pool: 2.0 }")],
  ["huge escalations", set("caps", "{ max_escalations: 900719925474099312 }")],
  ["negative huge cap", set("caps", "{ max_children_per_pool: -900719925474099312 }")],
  ["float budget", set("caps", "{ budget: { codex: 1.5, other: [2] } }")],
  ["scalar offers", set("available", "[1, 2.0, true, null, [a, b], 900719925474099312]")],
  ["map offer beside a bad one", set("available", "[{ a: 1.0 }, bad]")],
  ["float ladder", set("ladder", "1.5")],
  ["map ladder", set("ladder", "{}")],
  ["collection ladder entries", set("ladder", "[[a], { b: 2.0 }, 3.0]")],
  ["collection multi_item", set("multi_item", "[a]")],
  ["empty collection multi_item", set("multi_item", "[]")],
  ["zero float multi_item", set("multi_item", "0.0")],
  [
    "unknown implementer with CLI offers",
    set("role", "reviewer") + "implementer: nobody\n",
    ["--available", "codex:gpt-6-2-sol"],
  ],
  ["unknown implementer", set("role", "reviewer") + "implementer: nobody\n"],
];

for (const [name, spec, extra = []] of cases) {
  void test(`launch spec matches Python: ${name}`, () => {
    const python = run(
      "python3",
      [skillFile("scripts/orch.py"), "launch", ...extra],
      spec,
      "python",
    );
    const native = run(
      process.execPath,
      [join(import.meta.dirname, "../cli.ts"), "launch", ...extra],
      spec,
      "ts",
    );
    assert.deepEqual(native, python);
  });
}

void test("a launch spec whose accepted offer is not text defers and writes nothing", () => {
  const native = run(
    process.execPath,
    [join(import.meta.dirname, "../cli.ts"), "launch"],
    set("available", "[{ a: 1.0 }]"),
    "ts",
  );
  assert.equal(native.stdout, "");
  assert.ok(native.stderr.startsWith("error: offer is not text\n"));
  assert.equal(native.payload, '{"clientRequestId":"<id>"}\n');
});
