import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixture, pythonSelect, type Box } from "../../tooling/parity/select-journal-fixture.ts";
import { runSelect } from "../commands-routing/select.ts";

const CLI = join(import.meta.dirname, "..", "cli.ts");
const ORCH = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-10T12:00:00+00:00";
const REVIEWER = [
  "--available",
  "codex:gpt-6-2-sol,claude:claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--now",
  NOW,
  "--role",
  "reviewer",
  "--implementer",
  "claude-opus-5-5",
];

function withFollowups(box: Box, followups: string): string {
  const assets = readFileSync(box.env.assetsPath, "utf8") + followups + "\n";
  writeFileSync(box.env.assetsPath, assets);
  return assets;
}

function refuseWithoutPython(box: Box, args: string[], lines: string[]): void {
  const bin = join(box.root, "bin");
  const called = join(bin, "called");
  mkdirSync(bin, { recursive: true });
  for (const name of ["python", "python3"]) {
    const executable = join(bin, name);
    writeFileSync(executable, `#!/bin/sh\ntouch "${called}"\nexit 99\n`);
    chmodSync(executable, 0o755);
  }
  const snapshot = () =>
    readdirSync(box.root, { recursive: true, encoding: "utf8" }).sort((a, b) => a.localeCompare(b));
  const before = snapshot();
  const assets = readFileSync(box.env.assetsPath);
  const ledger = readFileSync(box.ledger);
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: box.work,
    env: { ...box.env.env, AO_ALLOW_PYTHON: "0", PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stdout, lines.join("\n") + "\n");
  assert.equal(result.stderr, "");
  assert.equal(existsSync(called), false);
  assert.deepEqual(readFileSync(box.env.assetsPath), assets);
  assert.deepEqual(readFileSync(box.ledger), ledger);
  assert.deepEqual(snapshot(), before);
}

void test("tracked select refuses non-iterable follow-ups natively with Python disabled", () => {
  const args = [...REVIEWER, "--ref", "item-7", "--run-id", "run-1"];
  fixture((box) => {
    withFollowups(box, "followups: 7");
    refuseWithoutPython(
      box,
      ["select", ...args],
      [
        "error: followups is not iterable",
        "action: make followups a list in assets.yaml and rerun",
      ],
    );
  });
  fixture((box) => {
    withFollowups(box, "followups: 7");
    const result = pythonSelect(box, args);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stderr.includes("object is not iterable"), result.stderr);
  });
});

void test("select preserves follow-up cases Python accepts", () => {
  for (const [suffix, note] of [
    ["followups: {a: 1}", ""],
    ["followups: 7", "advisory: reminder unavailable; retry on the next run"],
    [
      "followups:\n  - {kind: resume, ref: item-1, needs: any, recorded_at: 20261201}",
      "note: 1 stale follow-up(s); run orch.py followups --stale",
    ],
  ] as const) {
    fixture((box) => {
      withFollowups(box, suffix);
      const actual = runSelect(REVIEWER, box.env);
      assert.equal(actual.kind, "handled", JSON.stringify(actual));
      const expected = pythonSelect(box, REVIEWER);
      assert.equal(expected.status, 0, expected.stdout + expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      assert.equal(actual.stdout, expected.stdout);
      if (note !== "") assert.ok(actual.stdout.includes(note), actual.stdout);
    });
  }
});

const OFFERS = "codex:gpt-6-2-sol,claude:claude-opus-5-5";
const FORMS = [
  ["--surface-rule", "stacked"],
  ["--ui", "--prefer-family", "openai"],
];
const untracked = (available: string, form: readonly string[]): string[] => [
  "--available",
  available,
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--now",
  NOW,
  ...form,
];

/** The engine alone, with no Python to fall back to, and Python alone. */
function answers(box: Box, args: string[]) {
  const engine = spawnSync(process.execPath, [CLI, "select", ...args], {
    cwd: box.work,
    env: { ...box.env.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
    encoding: "utf8",
  });
  const pinned = { AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1", AO_LEDGER_CACHE: "0" };
  const env = { ...box.env.env, ...pinned };
  return { engine, python: pythonSelect({ ...box, env: { ...box.env, env } }, args) };
}

function gatePools(box: Box, lines: string): void {
  const text = readFileSync(box.env.assetsPath, "utf8");
  writeFileSync(box.env.assetsPath, text.replaceAll("status: ok", lines));
}

void test("untracked implementer stops read no follow-ups before an offer is usable", () => {
  for (const form of FORMS)
    for (const followups of ["", "followups: 7", "followups: {a: 1}"])
      for (const [available, gated, status] of [
        [OFFERS, true, 3],
        ["codex:not-in-catalog", false, 2],
        [OFFERS + ",other:not-in-catalog", true, 2],
      ] as const)
        fixture((box) => {
          if (gated) gatePools(box, "status: ok\n    policy: avoid");
          withFollowups(box, followups);
          const { engine, python } = answers(box, untracked(available, form));
          assert.equal(python.status, status, python.stdout + python.stderr);
          assert.deepEqual(
            [engine.status, engine.stdout, engine.stderr],
            [python.status, python.stdout, python.stderr],
          );
          const note = engine.stdout.includes("advisory: reminder unavailable");
          assert.equal(note, followups === "followups: 7");
        });
});

void test("untracked implementer dispatches refuse non-iterable follow-ups like Python", () => {
  for (const form of FORMS)
    fixture((box) => {
      withFollowups(box, "followups: 7");
      const { engine, python } = answers(box, untracked(OFFERS, form));
      assert.equal(python.status, 1, python.stdout + python.stderr);
      assert.ok(python.stderr.includes("object is not iterable"), python.stderr);
      assert.equal(engine.status, 1, engine.stdout + engine.stderr);
      assert.ok(engine.stdout.startsWith("error: followups is not iterable\naction: "));
    });
});

void test("an untracked implementer still leaves questions for the user to Python", () => {
  fixture((box) => {
    gatePools(box, "status: ok\n    pay_per_use: true");
    withFollowups(box, "preferences:\n  pay_per_use: ask");
    const result = runSelect(untracked(OFFERS, ["--surface-rule", "stacked"]), box.env);
    assert.equal(result.kind, "defer", JSON.stringify(result));
  });
});

// The one deliberate difference: Python crashes after the same lines, and the engine holds.
void test("an untracked quota hold exits 4 where Python crashes on a scalar follow-up", () => {
  fixture((box) => {
    gatePools(box, "status: exhausted\n    resets_at: 2026-12-11T12:00:00Z");
    withFollowups(box, "followups: 7");
    const { engine, python } = answers(box, untracked(OFFERS, []));
    assert.equal(python.status, 1, python.stdout + python.stderr);
    assert.ok(python.stderr.includes("object is not iterable"), python.stderr);
    assert.equal(engine.status, 4, engine.stdout + engine.stderr);
    assert.equal(engine.stderr, "");
    assert.ok(python.stdout.includes("advisory: reminder unavailable"), python.stdout);
    assert.equal(
      engine.stdout,
      python.stdout +
        "action: hold until 2026-12-11T12:02:00+00:00; no follow-up was recorded (no --ref): " +
        "add one with followups --add --kind resume\n",
    );
  });
});

void test("history calibration refuses invalid catalog IDs natively with Python disabled", () => {
  fixture((box) => {
    const catalog = join(box.work, "test-catalog.yaml");
    const args = ["history", "--calibration", "--now", NOW, "--catalog", catalog];
    for (const model of ["{}", "{id: []}", "{id: {}}"]) {
      const text = `models: [${model}]\n`;
      writeFileSync(catalog, text);
      refuseWithoutPython(box, args, [
        "error: invalid model ID",
        "action: give every model in the catalog a text id and rerun",
      ]);
      assert.equal(readFileSync(catalog, "utf8"), text);
      const py = spawnSync("python3", [ORCH, ...args], {
        cwd: box.work,
        env: { ...box.env.env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
        encoding: "utf8",
      });
      assert.equal(py.status, 1, py.stdout + py.stderr);
      assert.ok(py.stderr.includes("KeyError") || py.stderr.includes("TypeError"), py.stderr);
    }
  });
});
