import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { skillFile } from "../skill-dir.ts";
import { beforeEffects, withBeforeWrite } from "../slice-router/wrote.ts";
import { resolveGateTarget } from "./launch-gate.ts";
import { runLaunch } from "./launch.ts";

const STATE = ".config/agent-orchestration";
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
const UUID = "46b27a73-3e68-4aec-a356-44357cfc6365";
const PAYLOAD = "task.payload.json";
const STALE = '{"modelSelection":{},"clientRequestId":"old"}\n';

function snapshot(cwd: string, parity = false) {
  return readdirSync(cwd, { recursive: true, encoding: "utf8" })
    .sort()
    .map((relative) => {
      const path = join(cwd, relative);
      const info = statSync(path);
      if (info.isDirectory()) return [relative, info.mode, null];
      const bytes = readFileSync(path);
      // SQLite encodes the library version that initialized the lock in its header.
      if (parity && relative.endsWith(".lock.sqlite")) bytes.fill(0, 96, 100);
      if (parity && relative.endsWith("/ledger.jsonl"))
        return [
          relative,
          info.mode,
          bytes
            .toString()
            .split("\n")
            .map((line) => {
              if (line === "") return line;
              const id = (JSON.parse(line) as { idempotency_key?: string }).idempotency_key;
              return id === undefined ? line : line.replace(id, "<uuid>");
            })
            .join("\n"),
        ];
      return [relative, info.mode, bytes];
    });
}

function fixture(t: test.TestContext, spec: string) {
  const cwd = mkdtempSync(join(tmpdir(), "launch-o4-pr2-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const assetsPath = join(cwd, STATE, "assets.yaml");
  const env = {
    HOME: cwd,
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    AO_ENGINE: "python",
    AO_LEDGER_CACHE: "0",
    _AO_HANDED_OFF: "1",
    AO_HOST_ID: "test-host",
  };
  const seed = () => {
    mkdirSync(join(cwd, STATE), { recursive: true });
    mkdirSync(join(cwd, ".agents"));
    writeFileSync(join(cwd, ".agents/orchestration.md"), "- Repo-name: orchard\n");
    writeFileSync(assetsPath, ASSETS);
    writeFileSync(join(cwd, "task.launch.yaml"), spec);
    writeFileSync(
      join(cwd, "brief.txt"),
      "GOAL: Fix parser.\nCONTEXT / KNOWN FACTS: Quotes fail.\nVERIFICATION: Run tests.\n",
    );
    writeFileSync(join(cwd, PAYLOAD), STALE);
    writeFileSync(
      join(cwd, STATE, "ledger.jsonl"),
      '{"event":"gate","gate":"launch","ref":"orchard/#8","reason":"no-offers","ts":"2026-11-25T10:00:00Z"}\n',
    );
    const index = join(cwd, STATE, "ledger.jsonl.gates.json");
    writeFileSync(index, "{}");
    const target = resolveGateTarget(join(cwd, "task.launch.yaml"), { assetsPath });
    assert.ok(target);
    const ref = `orchard${target.suffix}`;
    const gate = {
      gate: "launch",
      ref,
      reason: "no-offers",
      inputs: null,
      grants: {},
      followups: [],
    };
    writeFileSync(
      join(cwd, STATE, "ledger.jsonl.gates.json"),
      JSON.stringify({ [`launch:${ref}`]: gate }) + "\n",
    );
  };
  seed();
  return {
    cwd,
    env,
    assetsPath,
    repoRoot: cwd,
    reset() {
      for (const child of readdirSync(cwd)) rmSync(join(cwd, child), { recursive: true });
      seed();
    },
  };
}

const RESUME = ["--harness", "codex", "--resume", UUID] as const;
const MANAGED = SPEC.replace("role: implementer", "role: orchestrator") + "plan: plan.md\n";
const COMPILED = SPEC.replace("brief:", "brief_inputs:") + "harness: t3\n";
const command = (flags: readonly string[]) => [
  "task.launch.yaml",
  "--now",
  "2026-11-26T12:34:56Z",
  ...flags,
];

function runNativeCli(args: readonly string[], ctx: ReturnType<typeof fixture>) {
  const cli = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../cli.ts"), "launch", ...args],
    { cwd: ctx.cwd, env: { ...ctx.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }, encoding: "utf8" },
  );
  assert.ifError(cli.error);
  return { status: "handled", exitCode: cli.status, stdout: cli.stdout, stderr: cli.stderr };
}

const VALID_PLAN = "# Wave\n\n## Current state\n\n- State: running\n- Owner: coordinator\n";
const ITEM_PAUSE =
  VALID_PLAN +
  '<!-- orch:paused {"item slice": "wait"} -->\n\n' +
  "| ID | Item | State | PR / issue | Needs owner |\n" +
  "| --- | --- | --- | --- | --- |\n" +
  "| slice | Slice | running | prune-cherry | no |\n";
const MANAGED_PREVIEW =
  COMPILED.replace("role: implementer", "role: orchestrator") + "plan: plan.md\n";

for (const [name, spec, flags, status] of [
  ["Codex resume payload", SPEC, RESUME, 0],
  ["resume with empty gate index", SPEC, RESUME, 0],
  ["resume preserves an unrelated gate with Unicode metadata", SPEC, RESUME, 0],
  ["resume with custom output", SPEC, [...RESUME, "--out", "new/resume.json"], 0],
  ["managed resume", MANAGED, RESUME, 0],
  ["managed custom output", MANAGED, ["--out", "new/managed.json"], 0],
  ["managed preview", MANAGED_PREVIEW, ["--print-brief"], 0],
  ["held preview", MANAGED_PREVIEW, ["--print-brief"], 0],
  ["invalid preview plan", MANAGED_PREVIEW, ["--print-brief"], 1],
  ["held item by title ref", MANAGED, [], 0],
  ["held resume by sidecar", MANAGED, RESUME, 0],
  ["unrelated resume sidecar", MANAGED, RESUME, 0],
  ["held resume by scanned sidecar", SPEC, RESUME, 0],
  ["unrelated scanned resume pause", SPEC, RESUME, 0],
  [
    "punctuation title ignores the fallback payload slug for pause matching",
    SPEC.replace("prune cherry", '"***"'),
    [],
    0,
  ],
  ["compiled print brief", COMPILED, ["--print-brief"], 0],
  [
    "preview with offers overriding the spec",
    COMPILED.replace("gpt-6-2-sol", "absent"),
    ["--print-brief", "--available", "  codex:gpt-6-2-sol, "],
    0,
  ],
  [
    "preview with an offer file",
    COMPILED.replace("gpt-6-2-sol", "absent"),
    ["--print-brief", "--available", "@offers.txt"],
    0,
  ],
  [
    "preview with capabilities JSON",
    COMPILED.replace("gpt-6-2-sol", "absent"),
    ["--print-brief", "--available", "@capabilities.json"],
    0,
  ],
  [
    "preview with unknown wait guidance",
    COMPILED,
    ["--print-brief", "--harness", "unregistered"],
    0,
  ],
  [
    "preview with an unreadable offer file",
    COMPILED,
    ["--print-brief", "--available", "@absent.txt"],
    1,
  ],
  [
    "preview with conversation language, ref and paths",
    COMPILED,
    ["--print-brief", "--conversation-language", "es", "--ref", "task-a", "--paths", "./src/a.ts"],
    0,
  ],
  [
    "preview with an invalid language",
    COMPILED,
    ["--print-brief", "--conversation-language", "invalid tag"],
    1,
  ],
  ["preview with an invalid path", COMPILED, ["--print-brief", "--paths", "/outside"], 1],
  [
    "preview with empty execution options",
    COMPILED,
    ["--print-brief", "--run-id=", "--resume=", "--codex-profile=", "--run-resume="],
    1,
  ],
  ["invalid compiled brief to stderr", COMPILED, ["--print-brief"], 1],
  ["resume requires Codex", SPEC, ["--resume", UUID], 1],
  [
    "resume UUID must be canonical",
    SPEC,
    ["--harness", "codex", "--resume", UUID.toUpperCase()],
    1,
  ],
  [
    "scheduled resume needs an original session",
    SPEC,
    ["--harness", "codex", "--run-resume", "continue"],
    1,
  ],
  [
    "scheduled resume with an invalid session",
    SPEC,
    ["--harness", "codex", "--run-resume", "continue", "--resume", "invalid"],
    1,
  ],
  ["manual run ID requires compiled inputs", SPEC, ["--run-id", "selection-2"], 1],
] as const) {
  await test(name, (t) => {
    const ctx = fixture(t, spec);
    const args = command(flags);
    const setup = () => {
      if (name === "preview with capabilities JSON")
        writeFileSync(
          join(ctx.cwd, "capabilities.json"),
          JSON.stringify({
            providers: [
              { id: "disabled", canRunChildTask: true, enabled: false, models: ["unused"] },
              { id: "codex", canRunChildTask: true, models: [{ id: "gpt-6-2-sol" }] },
            ],
          }),
        );
      if (name === "preview with an offer file")
        writeFileSync(join(ctx.cwd, "offers.txt"), "# discovery sample\ncodex:gpt-6-2-sol\n");
      if (spec === MANAGED || spec === MANAGED_PREVIEW) {
        const content =
          name === "held preview"
            ? VALID_PLAN + '<!-- orch:paused {"plan": "wait"} -->\n'
            : name === "invalid preview plan"
              ? "# Missing state\n"
              : name === "held item by title ref"
                ? ITEM_PAUSE
                : VALID_PLAN;
        writeFileSync(join(ctx.cwd, "plan.md"), content);
      }
      if (name.includes("sidecar") || name === "unrelated scanned resume pause") {
        const scanned = spec === SPEC;
        const folder = scanned ? join(ctx.cwd, STATE, "plans") : ctx.cwd;
        if (scanned) mkdirSync(folder);
        const plan = ITEM_PAUSE.replace("prune-cherry", "elsewhere");
        writeFileSync(join(folder, "plan.md"), plan);
        writeFileSync(
          join(folder, "plan.threads.json"),
          JSON.stringify({
            repo: "orchard",
            threads: [
              {
                id: UUID,
                ref: name.startsWith("held") ? "elsewhere" : "unrelated",
                state: "running",
                role: "implementer",
              },
            ],
          }),
        );
      }
      if (name.startsWith("punctuation title")) {
        const folder = join(ctx.cwd, STATE, "plans");
        mkdirSync(folder);
        writeFileSync(
          join(folder, "task.md"),
          VALID_PLAN + '<!-- orch:paused {"plan": "wait"} -->\n',
        );
      }
      if (name === "resume with empty gate index")
        writeFileSync(join(ctx.cwd, STATE, "ledger.jsonl.gates.json"), "{}\n");
      if (name === "resume preserves an unrelated gate with Unicode metadata") {
        const index = join(ctx.cwd, STATE, "ledger.jsonl.gates.json");
        const state = JSON.parse(readFileSync(index, "utf8")) as Record<string, unknown>;
        state["launch:orchard/#8"] = {
          gate: "launch",
          ref: "orchard/#8",
          reason: "no-offers",
          inputs: null,
          grants: {},
          followups: [],
          note: "café",
        };
        writeFileSync(index, JSON.stringify(state));
      }
      if (name === "invalid compiled brief to stderr")
        writeFileSync(join(ctx.cwd, "brief.txt"), "GOAL: only\n");
    };
    setup();
    const python = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
      cwd: ctx.cwd,
      env: ctx.env,
      encoding: "utf8",
    });
    assert.ifError(python.error);
    assert.equal(python.status, status, python.stdout + python.stderr);
    if (name.startsWith("held"))
      assert.ok(
        (python.stdout + python.stderr).includes(
          name === "held preview" ? "action: hold plan plan" : "action: hold item plan",
        ),
      );
    if (name.startsWith("unrelated"))
      assert.ok(python.stdout.includes("action: run command from the payload"));
    const expected = snapshot(ctx.cwd, true);
    ctx.reset();
    setup();
    const result =
      name === "compiled print brief" ||
      name.startsWith("preview with") ||
      name === "Codex resume payload"
        ? runNativeCli(args, ctx)
        : runLaunch(args, ctx);
    assert.deepEqual(result, {
      status: "handled",
      exitCode: status,
      stdout: python.stdout,
      stderr: python.stderr,
    });
    assert.deepEqual(snapshot(ctx.cwd, true), expected);
  });
}

for (const [name, spec, flags, reason] of [
  [
    "scheduled child execution",
    SPEC,
    [
      "--harness",
      "codex",
      "--resume",
      UUID,
      "--run-resume",
      "continue",
      "--out",
      "new/payload.json",
    ],
    "scheduled Codex resume executes a child",
  ],
  [
    "custom compiled run identity",
    COMPILED,
    ["--run-id", "selection-2"],
    "compiled launch with run ID",
  ],
  ["compiled resume", COMPILED, RESUME, "compiled Codex resume needs Python"],
  [
    "unresolved preview offer",
    COMPILED.replace("gpt-6-2-sol", "unknown"),
    ["--print-brief"],
    "execution mode model refusal needs Python",
  ],
  [
    "unresolved resume offer",
    SPEC.replace("gpt-6-2-sol", "unknown"),
    RESUME,
    "execution mode model refusal needs Python",
  ],
  ["unrecognized gate", SPEC, RESUME, "Codex resume gate needs Python"],
  ["unusable gate lock", SPEC, RESUME, "Codex resume gate needs Python"],
  ["unusable ledger lock", SPEC, RESUME, "Codex resume gate needs Python"],
  ["corrupt probe lock", COMPILED, ["--print-brief"], "static probe assets lock needs Python"],
  ["unsupported lock", COMPILED, ["--print-brief"], "static probe assets lock needs Python"],
  ["live provider state", COMPILED, ["--print-brief"], "probe runs before launch resolution"],
] as const) {
  await test(`${name} defers before any write or lock`, (t) => {
    const ctx = fixture(t, spec);
    if (name === "unsupported lock") mkdirSync(ctx.assetsPath + ".lock.sqlite");
    if (name === "unrecognized gate")
      writeFileSync(join(ctx.cwd, STATE, "ledger.jsonl.gates.json"), '{"invalid":{}}');
    const corrupt = {
      "corrupt probe lock": ctx.assetsPath + ".lock.sqlite",
      "unusable gate lock": join(ctx.cwd, STATE, "ledger.jsonl.gates.json.lock.sqlite"),
      "unusable ledger lock": join(ctx.cwd, STATE, "ledger.jsonl.write.lock.sqlite"),
    } as Record<string, string>;
    const lock = corrupt[name];
    if (lock !== undefined) writeFileSync(lock, "not a database", { mode: 0o600 });
    if (name === "live provider state") mkdirSync(join(ctx.cwd, ".codex"));
    const before = snapshot(ctx.cwd);
    assert.deepEqual(
      beforeEffects(() => runLaunch(command(flags), ctx)),
      {
        status: "defer",
        reason,
      },
    );
    assert.deepEqual(snapshot(ctx.cwd), before);
  });
}

function pythonResume(ctx: ReturnType<typeof fixture>, setup = "") {
  const prefix =
    setup === ""
      ? [skillFile("scripts/orch.py")]
      : [
          "-c",
          `import sys
from pathlib import Path
sys.path.insert(0, sys.argv.pop(1))
import orch
gate_state = orch._sibling_module("orch_gate_state")
passed = gate_state._Gate.passed
def race(self):
    ${setup}
    return passed(self)
gate_state._Gate.passed = race
sys.exit(orch.main())
`,
          skillFile("scripts"),
        ];
  return spawnSync("python3", [...prefix, "launch", ...command(RESUME)], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
    timeout: 25_000,
  });
}

await test("an expired retry_after resolves as changed in Python and defers natively", (t) => {
  const ctx = fixture(t, SPEC);
  const index = join(ctx.cwd, STATE, "ledger.jsonl.gates.json");
  const state = JSON.parse(readFileSync(index, "utf8")) as Record<string, Record<string, unknown>>;
  for (const entry of Object.values(state)) entry.retry_after = "2026-11-25T00:00:00Z";
  writeFileSync(index, JSON.stringify(state));
  const before = snapshot(ctx.cwd);
  assert.deepEqual(
    beforeEffects(() => runLaunch(command(RESUME), ctx)),
    {
      status: "defer",
      reason: "Codex resume gate needs Python",
    },
  );
  assert.deepEqual(snapshot(ctx.cwd), before);
  const oracle = pythonResume(ctx);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.ok(
    readFileSync(join(ctx.cwd, STATE, "ledger.jsonl"), "utf8").includes(
      '"reason":"resolved-changed"',
    ),
  );
});

await test("a ledger lock corrupted after preflight preserves the payload and emits Python's warning", (t) => {
  const ctx = fixture(t, SPEC);
  const lock = join(STATE, "ledger.jsonl.write.lock.sqlite");
  const oracle = pythonResume(ctx, `Path(${JSON.stringify(lock)}).mkdir()`);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.ok(oracle.stdout.includes("note: gate telemetry could not be recorded;"));
  const expected = snapshot(ctx.cwd, true);
  ctx.reset();
  const result = withBeforeWrite(
    () => mkdirSync(join(ctx.cwd, lock)),
    () => runLaunch(command(RESUME), ctx),
  );
  assert.deepEqual(result, {
    status: "handled",
    exitCode: 0,
    stdout: oracle.stdout,
    stderr: oracle.stderr,
  });
  assert.deepEqual(snapshot(ctx.cwd, true), expected);
});

await test("assets lock contention leaves the stale payload available for Python", (t) => {
  const ctx = fixture(t, SPEC);
  const args = command(RESUME);
  const code = `import os, sqlite3, subprocess, sys
path = sys.argv[1]
fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
os.close(fd)
with sqlite3.connect(path) as db:
    db.executescript("CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=1)); INSERT INTO guard VALUES(1); PRAGMA user_version=1")
    db.execute("BEGIN IMMEDIATE")
    child = subprocess.run(sys.argv[2:], timeout=22)
sys.exit(child.returncode)
`;
  const cli = spawnSync(
    "python3",
    [
      "-c",
      code,
      ctx.assetsPath + ".lock.sqlite",
      process.execPath,
      join(import.meta.dirname, "../cli.ts"),
      "launch",
      ...args,
    ],
    {
      cwd: ctx.cwd,
      env: { ...ctx.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
      encoding: "utf8",
      timeout: 25_000,
    },
  );
  assert.ifError(cli.error);
  assert.notEqual(cli.status, 0);
  assert.ok(
    (cli.stdout + cli.stderr).includes("static probe assets lock needs Python"),
    cli.stdout + cli.stderr,
  );
  assert.equal(readFileSync(join(ctx.cwd, PAYLOAD), "utf8"), STALE);
  const assetsLock = ctx.assetsPath + ".lock.sqlite";
  const lockBytes = readFileSync(assetsLock);
  const oracle = pythonResume(ctx);
  assert.equal(oracle.status, 0, oracle.stderr);
  const expected = snapshot(ctx.cwd, true);
  ctx.reset();
  writeFileSync(assetsLock, lockBytes, { mode: 0o600 });
  assert.deepEqual(runLaunch(args, ctx), {
    status: "handled",
    exitCode: 0,
    stdout: oracle.stdout,
    stderr: oracle.stderr,
  });
  assert.deepEqual(snapshot(ctx.cwd, true), expected);
});
