import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { initHermeticGit } from "../../tooling/git-hermetic.fixture.ts";
import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { SLICE_A_COMMANDS, dispatchSliceA, type SliceACommand } from "./entry.ts";

// Rolling Slice A soak: every command goes through `dispatchSliceA` with engine `ts` in a
// throwaway HOME and working directory, next to the real orch.py on the same files. `handled`
// cases match stdout, stderr and exit code byte for byte and leave the same files; `defer`
// cases hand over to Python (some because the oracle would record state).
const root = new URL("../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Case = {
  name: string;
  command: SliceACommand;
  args: string[];
  files?: Record<string, string>;
  home?: Record<string, string>;
  /** Working directory below the sandbox `work` directory (default: `work` itself). */
  cwd?: string;
  /** Run `git init` in `work` first. */
  git?: boolean;
  defers?: boolean;
  refusal?: string;
  oracleWrites?: boolean;
  /** Both engines record state: each starts from the same home and leaves the same files. */
  writes?: boolean;
};

const known = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const worker = ["--complexity", "standard", "--risk", "low"];
const rubric = [
  "size",
  "uncertainty",
  "deps",
  "consequences",
  "verification",
  "coordination",
].flatMap((key, at) => [`--${key}`, String(at % 3)]);
const check = ["--ref", "x", "--expected", "nothing"];
const policy = {
  ".agents/orchestration.md":
    "# Orchestration policy\n\n- Implement: use subagents\n- Land: queue\n",
};
const brief = "GOAL: text\nCONTEXT / KNOWN FACTS: text\nVERIFICATION: text\n";

const cases: Case[] = [
  { name: "classify", command: "classify", args: rubric },
  { name: "surface", command: "surface", args: ["--phases", "3", "--approved"] },
  { name: "policy", command: "policy", args: ["--repo", "."], files: policy },
  {
    name: "select refusal",
    command: "select",
    args: ["--available", known, "--role", "reviewer", ...worker],
  },
  { name: "defer refusal", command: "defer", args: ["--ref", "X", ...worker] },
  {
    name: "escalate refusal",
    command: "escalate",
    args: [
      "--role",
      "implementer",
      "--ref",
      "x",
      "--current",
      "a:b",
      "--cause",
      "rework",
      "--available",
      known,
    ],
  },
  {
    name: "dispatch-check refusal",
    command: "dispatch-check",
    args: ["--ref", " ", "--expected", "p:m@high"],
  },
  { name: "dispatch-check expecting nothing", command: "dispatch-check", args: check },
  {
    name: "launch check-brief",
    command: "launch",
    args: ["--check-brief", "b.txt"],
    files: { "b.txt": brief },
  },
  { name: "policy --check", command: "policy", args: ["--check"] },
  // Mutating or unported cases hand over to Python.
  { name: "classify help", command: "classify", args: ["--help"], defers: true },
  {
    name: "a first run ranks a worker",
    command: "select",
    args: ["--available", known, ...worker],
  },
  {
    name: "user hold refuses an unknown need without an assets file",
    command: "defer",
    args: ["--ref", "X", "--user-hold", "--needs", "provider:a/b"],
    refusal: "error: unknown target 'b' in --needs",
  },
  {
    name: "an escalation decision is recorded",
    command: "escalate",
    args: [
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--ref",
      "x",
      "--current",
      "codex:gpt-6-2-sol@medium",
      "--cause",
      "rework",
      "--run-id",
      "escalation-1",
      "--available",
      known,
    ],
    writes: true,
  },
  {
    name: "dispatch-check records state",
    command: "dispatch-check",
    args: ["--ref", "x", "--expected", "p:m@high"],
    defers: true,
    oracleWrites: true,
  },
  { name: "launch spec", command: "launch", args: ["task.launch.yaml"] },
  // Repository root: `launch` and `dispatch-check` read AGENTS.md at the checkout top level.
  {
    name: "dispatch-check outside a repository",
    command: "dispatch-check",
    args: check,
    files: { "pkg/x": "" },
    cwd: "pkg",
  },
  {
    name: "dispatch-check outside a repository sees cwd policy",
    command: "dispatch-check",
    args: check,
    files: { "pkg/AGENTS.md": "# a\n" },
    cwd: "pkg",
    defers: true,
  },
  {
    name: "dispatch-check in a subdirectory sees the root policy",
    command: "dispatch-check",
    args: check,
    git: true,
    files: { "AGENTS.md": "# a\n", "pkg/x": "" },
    cwd: "pkg",
  },
  {
    name: "dispatch-check in a subdirectory without policy files",
    command: "dispatch-check",
    args: check,
    git: true,
    files: { "pkg/x": "" },
    cwd: "pkg",
  },
  {
    name: "launch in a subdirectory",
    command: "launch",
    args: ["--check-brief", "b.txt"],
    git: true,
    files: { "pkg/b.txt": brief },
    cwd: "pkg",
  },
  {
    name: "policy in a subdirectory falls back to the root",
    command: "policy",
    args: ["--repo", "pkg"],
    git: true,
    files: { ...policy, "pkg/x": "" },
  },
  {
    name: "policy outside a repository",
    command: "policy",
    args: ["--repo", "."],
    files: policy,
    cwd: "pkg",
  },
  { name: "severity", command: "severity", args: [] },
];

const listing = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();

function lay(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

void test("every Slice A command has a process case", () => {
  assert.deepEqual(
    [...new Set(cases.map((spec) => spec.command))].sort(),
    [...SLICE_A_COMMANDS].sort(),
  );
});

for (const spec of cases) {
  await test(`${spec.command}: ${spec.name}`, () => {
    const sandbox = mkdtempSync(join(tmpdir(), "slice-a-parity-"));
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, "work");
      mkdirSync(home);
      mkdirSync(work);
      lay(home, spec.home ?? {});
      lay(work, spec.files ?? {});
      if (spec.cwd !== undefined) mkdirSync(join(work, spec.cwd), { recursive: true });
      const cwd = join(work, spec.cwd ?? ".");
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
      };
      if (spec.git === true) initHermeticGit(work, { env });
      const before = [listing(home), listing(work)];
      // The port is pure, so it runs first: the oracle may record state.
      const actual = guardDefer([spec.command, ...spec.args], () =>
        dispatchSliceA(spec.command, spec.args, {
          cwd,
          route: {
            assets: { preferences: { runtime: { engine: "ts" } } },
            env,
            nativeAvailable: true,
            nodeAvailable: true,
          },
        }),
      );
      const recorded = [listing(home), listing(work)];
      if (spec.writes === true) {
        assert.notDeepEqual(recorded, before, "the port records state");
        rmSync(home, { recursive: true });
        mkdirSync(home);
        lay(home, spec.home ?? {});
      } else assert.deepEqual(recorded, before, "the port must not write");
      const expected = spawnSync(orch.file, [...orch.lead, spec.command, ...spec.args], {
        cwd,
        encoding: "utf8",
        input: "",
        timeout: 60_000,
        env: { ...env, LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
      });
      const after = [listing(home), listing(work)];
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        if (spec.oracleWrites === true)
          assert.notDeepEqual(after, before, "the oracle records state");
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.deepEqual(after, recorded, "the oracle must leave the files the port left");
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      if (spec.refusal !== undefined) {
        assert.equal(actual.exitCode, 1);
        assert.ok(actual.stdout.startsWith(spec.refusal), actual.stdout);
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
