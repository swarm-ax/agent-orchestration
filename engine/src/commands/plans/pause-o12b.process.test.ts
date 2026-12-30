import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runPlansHold } from "./hold.ts";

const script = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../skills/agent-orchestration/scripts/orch.py",
);

const mark = (json: string): string => `<!-- orch:paused ${json} -->`;
const planWith = (extra: string[] = [], rows: string[] = []): string =>
  [
    "# Plan",
    "",
    "## Current state",
    "- Owner thread: t-owner",
    ...extra,
    "",
    "| ID | Title | PR/Issue | State | Needs owner | Threads | Thread harnesses |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");

const planNoOwner = (extra: string[] = [], rows: string[] = []): string =>
  [
    "# Plan",
    "",
    "## Current state",
    ...extra,
    "",
    "| ID | Title | PR/Issue | State | Needs owner | Threads | Thread harnesses |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");

type Case = {
  name: string;
  command: "pause" | "resume";
  args: string[];
  files: Record<string, string>;
};

const cases: Case[] = [
  {
    name: "pause Unicode filename and attached reason",
    command: "pause",
    args: ["--plan=señal.md", "--reason=café"],
    files: { "señal.md": planWith() },
  },
  {
    name: "pause and ref scope written on qualified repo ref",
    command: "pause",
    args: ["--plan", "p.md", "--ref", "org/repo#42", "--reason", "waiting on upstream"],
    files: { "p.md": planWith([], ["| a | Task A | org/repo#42 | in progress | - | | |"]) },
  },
  {
    name: "resume bare ref matches single qualified ref pause",
    command: "resume",
    args: ["--plan", "p.md", "--ref", "#42"],
    files: {
      "p.md": planWith(
        [mark('{"ref org/repo#42": "waiting"}')],
        ["| a | Task A | org/repo#42 | in progress | - | | |"],
      ),
    },
  },
  {
    name: "pause rejects ambiguous bare ref matching two qualified pauses",
    command: "pause",
    args: ["--plan", "p.md", "--ref", "#7", "--reason", "more"],
    files: { "p.md": planWith([mark('{"ref org/one#7": "r1", "ref org/two#7": "r2"}')]) },
  },
  {
    name: "pause rejects blank ref",
    command: "pause",
    args: ["--plan", "p.md", "--ref", "  ", "--reason", "r"],
    files: { "p.md": planWith() },
  },
  {
    name: "pause lists active non-owner child from Items table and thread_harnesses",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "hold"],
    files: {
      "p.md": planWith(
        [],
        ['| a | Task A | #1 | in progress | - | t-owner, t-child | {"t-child": "codex"} |'],
      ),
    },
  },
  {
    name: "pause lists open snapshot child and omits closed child and owner",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "hold"],
    files: {
      "p.md": planWith([], ["| a | Task A | org/repo#1 | in progress | - | | |"]),
      "p.threads.json": JSON.stringify({
        repo: "myrepo",
        threads: [
          {
            id: "t-owner",
            ref: "org/repo#1",
            role: "orchestrator",
            state: "running",
            harness: "claude",
          },
          {
            id: "t-open",
            ref: "org/repo#1",
            role: "implementer",
            state: "waiting",
            harness: "codex",
          },
          { id: "t-done", ref: "org/repo#1", role: "reviewer", state: "merged", harness: "codex" },
        ],
      }),
    },
  },
  {
    name: "resume item reports remaining ref hold covering same row",
    command: "resume",
    args: ["--plan", "p.md", "--item", "a"],
    files: {
      "p.md": planWith(
        [mark('{"item a": "item hold", "ref org/repo#42": "ref hold"}')],
        ["| a | Task A | org/repo#42 | in progress | - | | |"],
      ),
    },
  },
  {
    name: "resume unmatched lists active scopes with resume commands",
    command: "resume",
    args: ["--plan", "p.md"],
    files: {
      "p.md": planWith([mark('{"item a": "x", "ref org/repo#9": "y"}')]),
    },
  },
  {
    name: "resume unmatched truncates long scope list to board command",
    command: "resume",
    args: ["--plan", "p.md"],
    files: {
      "p.md": planWith([
        mark(
          JSON.stringify(
            Object.fromEntries(
              Array.from({ length: 12 }, (_, i) => [
                `ref org/very-long-repository-name-${i}#${100 + i}`,
                "r",
              ]),
            ),
          ),
        ),
      ]),
    },
  },
  {
    name: "resume item without Current state reports error",
    command: "resume",
    args: ["--plan", "p.md", "--item", "a"],
    files: { "p.md": "# Plan\n\nno state\n" },
  },
  {
    name: "pause omits snapshot owner_thread when plan omits Owner thread",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "hold"],
    files: {
      "p.md": planNoOwner([], ["| a | Task A | org/repo#1 | in progress | - | | |"]),
      "p.threads.json": JSON.stringify({
        repo: "myrepo",
        owner_thread: "t-orch",
        threads: [
          {
            id: "t-orch",
            ref: "org/repo#1",
            role: "implementer",
            state: "running",
            harness: "claude",
          },
          {
            id: "t-child",
            ref: "org/repo#1",
            role: "implementer",
            state: "waiting",
            harness: "codex",
          },
        ],
      }),
    },
  },
  {
    name: "pause omits unique open orchestrator role when plan omits Owner thread",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "hold"],
    files: {
      "p.md": planNoOwner([], ["| a | Task A | org/repo#1 | in progress | - | | |"]),
      "p.threads.json": JSON.stringify({
        repo: "myrepo",
        threads: [
          {
            id: "t-orch",
            ref: "org/repo#1",
            role: "orchestrator",
            state: "running",
            harness: "claude",
          },
          {
            id: "t-child",
            ref: "org/repo#1",
            role: "implementer",
            state: "waiting",
            harness: "codex",
          },
        ],
      }),
    },
  },
  {
    name: "pause prints harness unknown when snapshot harness is empty string",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "hold"],
    files: {
      "p.md": planWith([], ["| a | Task A | org/repo#1 | in progress | - | | |"]),
      "p.threads.json": JSON.stringify({
        repo: "myrepo",
        threads: [
          {
            id: "t-child",
            ref: "org/repo#1",
            role: "implementer",
            state: "waiting",
            harness: "",
          },
        ],
      }),
    },
  },
  {
    name: "resume empty item reports matching 'item '",
    command: "resume",
    args: ["--plan", "p.md", "--item", ""],
    files: {
      "p.md": planWith([mark('{"item a": "x"}')]),
    },
  },
  {
    name: "resume item by generated ID on a legacy table without ID column",
    command: "resume",
    args: ["--plan", "p.md", "--item", "i-4bb48e76"],
    files: {
      "p.md": [
        "# Plan",
        "",
        "## Current state",
        "- Owner thread: t-owner",
        mark('{"item i-4bb48e76": "item hold", "ref #1": "ref hold"}'),
        "",
        "| Item | What | PR/Issue | State | Needs owner |",
        "| --- | --- | --- | --- | --- |",
        "| W1 | Legacy | #1 | in progress | - |",
        "",
      ].join("\n"),
    },
  },
];

const deferCases: Case[] = [
  {
    name: "pause defers on snapshot with bogus state",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "hold"],
    files: {
      "p.md": planWith([], ["| a | Task A | org/repo#1 | in progress | - | | |"]),
      "p.threads.json": JSON.stringify({
        repo: "myrepo",
        threads: [{ id: "t-1", ref: "org/repo#1", role: "implementer", state: "bogus" }],
      }),
    },
  },
  {
    name: "pause defers on snapshot with missing role",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "hold"],
    files: {
      "p.md": planWith([], ["| a | Task A | org/repo#1 | in progress | - | | |"]),
      "p.threads.json": JSON.stringify({
        repo: "myrepo",
        threads: [{ id: "t-1", ref: "org/repo#1", state: "waiting" }],
      }),
    },
  },
  {
    name: "pause defers on snapshot with suspicious repo org/repo",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "hold"],
    files: {
      "p.md": planWith([], ["| a | Task A | org/repo#1 | in progress | - | | |"]),
      "p.threads.json": JSON.stringify({
        repo: "org/repo",
        threads: [{ id: "t-1", ref: "org/repo#1", role: "implementer", state: "waiting" }],
      }),
    },
  },
  {
    name: "pause defers on snapshot with duplicate thread IDs",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "hold"],
    files: {
      "p.md": planWith([], ["| a | Task A | org/repo#1 | in progress | - | | |"]),
      "p.threads.json": JSON.stringify({
        repo: "myrepo",
        threads: [
          { id: "t-dup", ref: "org/repo#1", role: "implementer", state: "running" },
          { id: "t-dup", ref: "org/repo#1", role: "implementer", state: "merged" },
        ],
      }),
    },
  },
];

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root).sort()) {
    if (name.endsWith(".sqlite")) continue;
    out[name] = readFileSync(join(root, name), "utf8");
  }
  return out;
}

for (const c of cases) {
  void test(c.name, () => {
    const base = mkdtempSync(join(tmpdir(), "ao-o12b-"));
    try {
      const pyHome = join(base, "py-home");
      const pyWork = join(base, "py-work");
      const tsHome = join(base, "ts-home");
      const tsWork = join(base, "ts-work");
      for (const dir of [pyHome, pyWork, tsHome, tsWork]) mkdirSync(dir, { recursive: true });
      for (const [name, content] of Object.entries(c.files)) {
        writeFileSync(join(pyWork, name), content);
        writeFileSync(join(tsWork, name), content);
      }
      const py = spawnSync("python3", [script, c.command, ...c.args], {
        cwd: pyWork,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: pyHome, LC_ALL: "C.UTF-8" },
      });
      const ts = runPlansHold(c.command, c.args, {
        cwd: tsWork,
        home: tsHome,
        repoRoot: tsWork,
        assetsPath: join(tsHome, ".config/agent-orchestration/assets.yaml"),
        env: { PATH: process.env.PATH ?? "", HOME: tsHome, LC_ALL: "C.UTF-8" },
      });
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, py.status);
      assert.equal(ts.stdout.replaceAll(tsWork, "<work>"), py.stdout.replaceAll(pyWork, "<work>"));
      assert.equal(ts.stderr.replaceAll(tsWork, "<work>"), py.stderr.replaceAll(pyWork, "<work>"));
      assert.deepEqual(snapshot(tsWork), snapshot(pyWork));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

for (const c of deferCases) {
  void test(c.name, () => {
    const base = mkdtempSync(join(tmpdir(), "ao-o12b-defer-"));
    try {
      const tsHome = join(base, "ts-home");
      const tsWork = join(base, "ts-work");
      for (const dir of [tsHome, tsWork]) mkdirSync(dir, { recursive: true });
      for (const [name, content] of Object.entries(c.files)) {
        writeFileSync(join(tsWork, name), content);
      }
      const ts = runPlansHold(c.command, c.args, {
        cwd: tsWork,
        home: tsHome,
        repoRoot: tsWork,
        assetsPath: join(tsHome, ".config/agent-orchestration/assets.yaml"),
        env: { PATH: process.env.PATH ?? "", HOME: tsHome, LC_ALL: "C.UTF-8" },
      });
      assert.equal(ts.status, "defer", JSON.stringify(ts));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

void test("scope conflict precedes missing flags and never opens a plan lock", () => {
  const cwd = mkdtempSync(join(tmpdir(), "hold-args-"));
  try {
    writeFileSync(join(cwd, "p.md"), planWith());
    const result = runPlansHold("pause", ["--plan=p.md", "--ref=a", "--ref=b", "--item=c"], {
      cwd,
      env: {},
      home: cwd,
      repoRoot: cwd,
      assetsPath: join(cwd, "assets.yaml"),
    });
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes("argument --item: not allowed with argument --ref"));
    assert.deepEqual(snapshot(cwd), { "p.md": planWith() });
    assert.deepEqual(readdirSync(cwd), ["p.md"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
