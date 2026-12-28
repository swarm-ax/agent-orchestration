import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { runLaunch } from "./launch.ts";
import type { DispatchEnv } from "./result.ts";

const here = new URL("./", import.meta.url).pathname;
const orch = join(here, "../../../skills/agent-orchestration/scripts/orch.py");

const root = mkdtempSync(join(tmpdir(), "launch-print-brief-"));
after(() => rmSync(root, { recursive: true, force: true }));

const VALID_SPEC = [
  "version: 1",
  "role: implementer",
  'title: "podar el cerezo"',
  "repo: .",
  "brief: brief.txt",
  "rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }",
  "available: [codex:gpt-6-2-sol]",
  "workspace: { strategy: root }",
  "",
].join("\n");

function makeFixture(name: string, spec: string, brief = "GOAL: test\n"): DispatchEnv {
  const dir = mkdtempSync(join(root, `${name}-`));
  writeFileSync(join(dir, "task.launch.yaml"), spec);
  writeFileSync(join(dir, "brief.txt"), brief);
  return { cwd: dir, assetsPath: join(dir, "assets.yaml"), repoRoot: dir };
}

function runPython(argv: readonly string[], env: DispatchEnv) {
  const done = spawnSync("python3", [orch, "launch", ...argv], {
    cwd: env.cwd,
    encoding: "utf8",
    input: "",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: env.cwd,
      XDG_CONFIG_HOME: join(env.cwd, ".config"),
      XDG_STATE_HOME: join(env.cwd, ".local/state"),
      AGENT_ORCHESTRATION_ASSETS: env.assetsPath,
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
    },
  });
  return { exitCode: done.status, stdout: done.stdout, stderr: done.stderr };
}

function assertParity(name: string, argv: readonly string[], spec = VALID_SPEC): void {
  void test(`parity: ${name}`, () => {
    const env = makeFixture("case", spec);
    const ts = runLaunch(argv, env);
    assert.equal(ts.status, "handled");
    const py = runPython(argv, env);
    assert.deepEqual({ exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr }, py);
  });
}

assertParity("print-brief with --harness t3", [
  "task.launch.yaml",
  "--print-brief",
  "--harness",
  "t3",
]);
assertParity("print-brief with --harness=t3", [
  "task.launch.yaml",
  "--print-brief",
  "--harness=t3",
]);
assertParity("print-brief with --harness codex", [
  "task.launch.yaml",
  "--print-brief",
  "--harness",
  "codex",
]);
assertParity("print-brief without harness", ["task.launch.yaml", "--print-brief"]);
assertParity(
  "print-brief with spec harness",
  ["task.launch.yaml", "--print-brief"],
  VALID_SPEC + "harness: t3\n",
);
assertParity(
  "print-brief with empty --harness falls back to spec",
  ["task.launch.yaml", "--print-brief", "--harness", ""],
  VALID_SPEC + "harness: codex\n",
);
assertParity("print-brief with empty --harness and no spec harness", [
  "task.launch.yaml",
  "--print-brief",
  "--harness",
  "",
]);

for (const [name, argv, spec, expectedReason] of [
  [
    "harness without print-brief keeps argparse defer",
    ["task.launch.yaml", "--harness", "codex"],
    VALID_SPEC,
    "flag needs argparse",
  ],
  [
    "available keeps argparse defer",
    ["task.launch.yaml", "--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol"],
    VALID_SPEC,
    "flag needs argparse",
  ],
  [
    "phase keeps argparse defer",
    ["task.launch.yaml", "--phase", "prepare"],
    VALID_SPEC,
    "flag needs argparse",
  ],
  [
    "bare spec defers",
    ["task.launch.yaml"],
    VALID_SPEC,
    "a launch resolves models and writes state",
  ],
  [
    "reviewer role defers",
    ["task.launch.yaml", "--print-brief", "--harness", "t3"],
    VALID_SPEC.replace("role: implementer", "role: reviewer") + "implementer: gpt-6-2-sol\n",
    "role needs Python",
  ],
  [
    "brief_inputs defers",
    ["task.launch.yaml", "--print-brief", "--harness", "t3"],
    VALID_SPEC.replace("brief: brief.txt", "brief_inputs: brief.txt"),
    "brief compilation needs Python",
  ],
  [
    "unknown key defers",
    ["task.launch.yaml", "--print-brief", "--harness", "t3"],
    VALID_SPEC + "extra: 1\n",
    "launch spec has unknown key",
  ],
  [
    "whole decimal literal defers",
    ["task.launch.yaml", "--print-brief", "--harness", "t3"],
    VALID_SPEC.replace("version: 1", "version: 1.0"),
    "decimal literal needs Python",
  ],
  [
    "non-string available entry defers",
    ["task.launch.yaml", "--print-brief", "--harness", "t3"],
    VALID_SPEC.replace("available: [codex:gpt-6-2-sol]", "available: [123]"),
    "available item needs Python",
  ],
  [
    "missing brief file defers",
    ["task.launch.yaml", "--print-brief", "--harness", "t3"],
    VALID_SPEC.replace("brief: brief.txt", "brief: missing.txt"),
    "spec or brief file unreadable",
  ],
] as const) {
  void test(`defer: ${name}`, () => {
    const env = makeFixture("case", spec);
    const ts = runLaunch(argv, env);
    assert.equal(ts.status, "defer");
    assert.ok(ts.reason.includes(expectedReason), `expected "${expectedReason}" in "${ts.reason}"`);
  });
}

void test("defer: invalid UTF-8 brief defers", () => {
  const env = makeFixture("utf8-brief", VALID_SPEC);
  writeFileSync(join(env.cwd, "brief.txt"), Buffer.from([0xff, 0xfe]));
  const ts = runLaunch(["task.launch.yaml", "--print-brief", "--harness", "t3"], env);
  assert.equal(ts.status, "defer");
  assert.ok(ts.reason.includes("not UTF-8"));
});

void test("defer: non-mapping assets defers", () => {
  const env = makeFixture("bad-assets", VALID_SPEC);
  writeFileSync(env.assetsPath, "- not-a-map\n");
  const ts = runLaunch(["task.launch.yaml", "--print-brief", "--harness", "t3"], env);
  assert.equal(ts.status, "defer");
  assert.ok(ts.reason.includes("assets unreadable"));
});

// Regression tests for PR #2489 round 1 review findings (F1–F7).
function assertDeferNoWrites(
  name: string,
  argv: readonly string[],
  spec: string,
  expectedReason: string,
  setup?: (env: DispatchEnv) => void,
): void {
  void test(`defer (regression): ${name}`, () => {
    const env = makeFixture("reg", spec);
    setup?.(env);
    const before = readdirSync(env.cwd).sort();
    const ts = runLaunch(argv, env);
    const afterFiles = readdirSync(env.cwd).sort();
    assert.equal(ts.status, "defer");
    assert.ok(ts.reason.includes(expectedReason), `expected "${expectedReason}" in "${ts.reason}"`);
    assert.deepEqual(afterFiles, before, "defer must not write files");
  });
}

// F1: ladder entry containing `/` defers.
assertDeferNoWrites(
  "F1 ladder entry with slash defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3"],
  VALID_SPEC + "ladder: [codex/gpt-6-2-sol@high]\n",
  "ladder entry invalid",
);

// F2: optional workspace field present and invalid (even when strategy: root) defers.
assertDeferNoWrites(
  "F2 workspace.base non-string with strategy root defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3"],
  VALID_SPEC.replace("workspace: { strategy: root }", "workspace: { strategy: root, base: 123 }"),
  "workspace.base",
);
assertDeferNoWrites(
  "F2 workspace.worktree_path empty with strategy root defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3"],
  VALID_SPEC.replace(
    "workspace: { strategy: root }",
    'workspace: { strategy: root, worktree_path: "" }',
  ),
  "workspace.worktree_path",
);

// F3: --harness containing whitespace defers instead of trimming.
assertDeferNoWrites(
  "F3 --harness spaces only defers",
  ["task.launch.yaml", "--print-brief", "--harness", "   "],
  VALID_SPEC,
  "harness flag contains whitespace",
);
assertDeferNoWrites(
  "F3 --harness padded defers",
  ["task.launch.yaml", "--print-brief", "--harness", " t3 "],
  VALID_SPEC,
  "harness flag contains whitespace",
);
assertDeferNoWrites(
  "F3 --harness with U+0085 defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3\u0085"],
  VALID_SPEC,
  "harness flag contains whitespace",
);

// F4: non-printable/non-ASCII available entry defers; U+0085-only brief defers.
assertDeferNoWrites(
  "F4 available entry with U+200B defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3"],
  VALID_SPEC.replace("available: [codex:gpt-6-2-sol]", "available: [codex:gpt-6-2-sol\u200b]"),
  "available entry needs Python",
);
assertDeferNoWrites(
  "F4 brief containing only U+0085 defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3"],
  VALID_SPEC,
  "brief file is empty",
  (env) => writeFileSync(join(env.cwd, "brief.txt"), "\u0085\n"),
);

// F5: catalog.local.yaml next to assets.yaml defers immediately with zero writes.
assertDeferNoWrites(
  "F5 catalog.local.yaml present defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3"],
  VALID_SPEC,
  "catalog.local.yaml present",
  (env) => writeFileSync(join(env.cwd, "catalog.local.yaml"), "providers: {}\n"),
);

// F6: spec path ending with `/` defers immediately.
assertDeferNoWrites(
  "F6 spec path ending with slash defers",
  ["task.launch.yaml/", "--print-brief", "--harness", "t3"],
  VALID_SPEC,
  "spec path needs Python",
);

// F7: stray unbalanced flow brackets and unclosed quotes defer.
assertDeferNoWrites(
  "F7 unbalanced closing bracket defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3"],
  VALID_SPEC + "harness: t3]\n",
  "unbalanced flow bracket needs Python",
);
assertDeferNoWrites(
  "F7 unbalanced opening brace defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3"],
  VALID_SPEC + "harness: {t3\n",
  "unbalanced flow bracket needs Python",
);
assertDeferNoWrites(
  "F7 unclosed single quote defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3"],
  VALID_SPEC.replace('title: "podar el cerezo"', "title: 'unclosed"),
  "unclosed quote needs Python",
);
assertDeferNoWrites(
  "F7 unclosed double quote defers",
  ["task.launch.yaml", "--print-brief", "--harness", "t3"],
  VALID_SPEC.replace('title: "podar el cerezo"', 'title: "unclosed'),
  "unclosed quote needs Python",
);
