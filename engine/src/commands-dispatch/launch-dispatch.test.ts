import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { writeAtomic } from "../commands/board/snapshot.ts";
import { skillFile } from "../skill-dir.ts";
import { dispatchLaunch } from "./launch-dispatch.ts";
import { writeLaunchPayloadFile } from "./launch-payload.ts";

type DispatchEnv = Parameters<typeof dispatchLaunch>[4];

const ASSETS = [
  "version: 1",
  "providers:",
  "  - id: codex",
  "    status: ok",
  "    groups:",
  "      - name: g",
  "        models: [gpt-6-2-sol]",
  "        status: ok",
  "        used_percent: 10",
  "        resets_at: 2027-01-02T00:00:00+00:00",
].join("\n");

const SPEC = (brief = "brief.txt") =>
  [
    "version: 1",
    "role: implementer",
    'title: "prune cherry"',
    "repo: .",
    `brief: ${brief}`,
    "rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }",
    "available: [codex:gpt-6-2-sol]",
    "workspace: { strategy: root }",
  ].join("\n");

function makeBox(t: test.TestContext): {
  root: string;
  home: string;
  work: string;
  state: string;
  env: DispatchEnv;
} {
  const root = mkdtempSync(join(tmpdir(), "ln4-reg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const work = join(root, "repo");
  const state = join(home, ".config/agent-orchestration");
  mkdirSync(join(state, "plans"), { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(state, "assets.yaml"), `${ASSETS}\n`, "utf8");
  writeFileSync(join(work, "brief.txt"), "GOAL: test\n", "utf8");
  writeFileSync(join(work, "task.launch.yaml"), `${SPEC()}\n`, "utf8");
  return {
    root,
    home,
    work,
    state,
    env: {
      cwd: work,
      assetsPath: join(state, "assets.yaml"),
      repoRoot: work,
      env: {
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_STATE_HOME: join(home, ".local/state"),
      },
    },
  };
}

await test("finding 1: owner pause matching slug holds without writing payload", (t) => {
  const { work, state, env } = makeBox(t);
  writeFileSync(
    join(state, "plans/orchard.md"),
    '# Orchard\n\n## Current state\n\n<!-- orch:paused {"ref prune-cherry": "hold"} -->\n',
    "utf8",
  );
  assert.deepEqual(
    dispatchLaunch("task.launch.yaml", skillFile("catalog.yaml"), undefined, undefined, env),
    {
      status: "handled",
      exitCode: 0,
      stdout: "action: hold ref orchard/prune-cherry until the owner resumes it\n",
      stderr: "",
    },
  );
  assert.equal(existsSync(join(work, "task.payload.json")), false);
});

await test("finding 2: invalid spec removes stale generated payload", (t) => {
  const { work, env } = makeBox(t);
  const payloadPath = join(work, "task.payload.json");
  const first = dispatchLaunch(
    "task.launch.yaml",
    skillFile("catalog.yaml"),
    undefined,
    undefined,
    env,
  );
  assert.equal(first.status, "handled");
  assert.equal(first.exitCode, 0);
  assert.equal(existsSync(payloadPath), true);

  writeFileSync(join(work, "task.launch.yaml"), `${SPEC("missing-brief.txt")}\n`, "utf8");
  const second = dispatchLaunch(
    "task.launch.yaml",
    skillFile("catalog.yaml"),
    undefined,
    undefined,
    env,
  );
  assert.equal(second.status, "handled");
  assert.equal(second.exitCode, 1);
  assert.equal(existsSync(payloadPath), false);
  assert.equal(second.stdout.includes("note: removed stale payload "), true);
});

await test("finding 3: repo Worker-self-review: full is written into payload message", (t) => {
  const { work, env } = makeBox(t);
  mkdirSync(join(work, ".agents"), { recursive: true });
  writeFileSync(join(work, ".agents/orchestration.md"), "- Worker-self-review: full\n", "utf8");
  const res = dispatchLaunch(
    "task.launch.yaml",
    skillFile("catalog.yaml"),
    undefined,
    undefined,
    env,
  );
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0);
  const payload = JSON.parse(readFileSync(join(work, "task.payload.json"), "utf8")) as {
    message: string;
  };
  assert.equal(
    payload.message.includes("\nworker self-review: full (references/brief-template.md)\n"),
    true,
  );
});

await test("finding 4: successful launch resolves real Python no-offers gate entry and logs resolution", (t) => {
  const { home, work, state, env } = makeBox(t);
  const specPath = join(work, "task.launch.yaml");
  const gatesIndex = join(state, "ledger.jsonl.gates.json");
  // Exercise Python's real `no-offers` path by scoping `_harness_offers` to `[]`.
  const scriptsDir = skillFile("scripts");
  const pyCode = [
    "import argparse, sys",
    `sys.path.insert(0, ${JSON.stringify(scriptsDir)})`,
    "import orch as core, orch_dispatch_launch as dl",
    "core._harness_offers = lambda _assets, _avail: []",
    `a = argparse.Namespace(cmd='launch', spec=${JSON.stringify(specPath)}, harness=None, available=None, out=None, run_id=None, resume=None, codex_profile=None, run_resume=None, check_brief=None, brief_role=None, print_brief=False, brief_output=None, assets=${JSON.stringify(join(state, "assets.yaml"))}, catalog=None, ledger=None, now=None, ref=None, plans_dir=None, exclude_provider=[], no_probe=True, conversation_language=None, full=False, paths=[])`,
    "sys.exit(dl.launch_cmd(core, a))",
  ].join("; ");
  try {
    execFileSync("python3", ["-c", pyCode], {
      cwd: work,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_STATE_HOME: join(home, ".local/state"),
        AGENT_ORCHESTRATION_ASSETS: join(state, "assets.yaml"),
      },
      stdio: "pipe",
    });
    assert.fail("expected Python to exit 2 on no-offers");
  } catch (error) {
    assert.equal((error as { status?: number }).status, 2);
  }
  const before = JSON.parse(readFileSync(gatesIndex, "utf8")) as Record<
    string,
    { ref: string; reason: string }
  >;
  const keys = Object.keys(before);
  assert.equal(keys.length, 1);
  const gateKey = keys[0];
  assert.ok(gateKey !== undefined && gateKey.startsWith("launch:"));
  const gateEntry = before[gateKey];
  assert.ok(gateEntry !== undefined);
  assert.equal(gateEntry.reason, "no-offers");
  const expectedRef = gateEntry.ref;
  assert.ok(expectedRef.includes("/item-"));

  const res = dispatchLaunch(
    "task.launch.yaml",
    skillFile("catalog.yaml"),
    undefined,
    undefined,
    env,
  );
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0);
  assert.equal(existsSync(gatesIndex), false);
  const lines = readFileSync(join(state, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(
      (line) => JSON.parse(line) as { event: string; gate: string; ref: string; reason: string },
    );
  const resolved = lines.find((row) => row.event === "gate" && row.reason === "resolved-changed");
  assert.ok(resolved !== undefined);
  assert.equal(resolved.gate, "launch");
  assert.equal(resolved.ref, expectedRef);
});

await test("finding 4b: symlink pointing to stale payload emits Python warning without removing symlink", (t) => {
  const { work, env } = makeBox(t);
  const target = join(work, "saved.payload.json");
  const link = join(work, "task.payload.json");
  writeFileSync(target, '{"modelSelection":{},"clientRequestId":"x"}\n', "utf8");
  symlinkSync(target, link);
  writeFileSync(join(work, "task.launch.yaml"), `${SPEC("missing-brief.txt")}\n`, "utf8");
  const res = dispatchLaunch(
    "task.launch.yaml",
    skillFile("catalog.yaml"),
    undefined,
    undefined,
    env,
  );
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 1);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(
    res.stdout.includes(
      `warning: stale payload at ${link} is a symlink; remove or replace it before dispatch`,
    ),
    true,
  );
});

await test("r3: symlink targeting a FIFO with no writer does not hang launch", (t) => {
  const { work, env } = makeBox(t);
  const fifo = join(work, "pipe.payload.json");
  const link = join(work, "task.payload.json");
  execFileSync("mkfifo", [fifo]);
  symlinkSync(fifo, link);
  writeFileSync(join(work, "task.launch.yaml"), `${SPEC("missing-brief.txt")}\n`, "utf8");
  const res = dispatchLaunch(
    "task.launch.yaml",
    skillFile("catalog.yaml"),
    undefined,
    undefined,
    env,
  );
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 1);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(res.stdout.includes("warning: stale payload"), false);
});

await test("finding 5: overwriting private 0o600 payload preserves mode and writeAtomic keeps 0o600 default", (t) => {
  const { work } = makeBox(t);
  const privatePath = join(work, "private.payload.json");
  writeFileSync(privatePath, '{"old":true}\n', "utf8");
  chmodSync(privatePath, 0o600);
  writeLaunchPayloadFile(privatePath, '{"new":true}\n');
  assert.equal(lstatSync(privatePath).mode & 0o777, 0o600);

  const defaultPath = join(work, "default.json");
  assert.equal(writeAtomic(defaultPath, "{}\n"), true);
  assert.equal(lstatSync(defaultPath).mode & 0o777, 0o600);
});
