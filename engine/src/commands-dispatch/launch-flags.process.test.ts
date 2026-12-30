// `launch`'s own flags against the Python oracle (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import { runLaunch } from "./launch.ts";

const NOW = "2030-03-02T12:00:00+00:00";
const inputs = "GOAL: Fix parser.\nCONTEXT / KNOWN FACTS: Quotes fail.\nVERIFICATION: Run tests.\n";
const implementer = `role: implementer
title: prune cherry
repo: .
brief_inputs: brief.txt
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
available: [codex:gpt-6-2-sol, "claudeAgent:claude-opus-5-5"]
workspace: { strategy: root }
`;
const reviewer = implementer.replace(
  "role: implementer",
  "role: reviewer\nimplementer: claudeAgent:claude-opus-5-5",
);
const manual = implementer.replace("brief_inputs: brief.txt", "brief: brief.txt");
const assets = `version: 1
providers:
  - id: codex
    status: ok
    groups:
      - name: g
        models: [gpt-6-2-sol]
        status: ok
        used_percent: 10
        resets_at: 2031-01-02T00:00:00+00:00
  - id: claudeAgent
    status: ok
    groups:
      - name: c
        models: [claude-opus-5-5]
        status: ok
        used_percent: 10
        resets_at: 2031-01-02T00:00:00+00:00
`;

const hexKey = pythonRegex(String.raw`"(run_id|idempotency_key)": ?"[0-9a-f]{32}"`, "g");
const selectionId = pythonRegex(String.raw`\b[0-9a-f]{32}\b`, "g");
const masked = (text: string): string =>
  text.replaceAll(hexKey, '"$1":"<key>"').replaceAll(selectionId, "<id>");

function files(dir: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const name of readdirSync(dir, { recursive: true }).map(String).toSorted()) {
    const path = join(dir, name);
    if (name.split("/").includes(".git") || !statSync(path).isFile()) continue;
    if (name.startsWith(".local/state/agent-orchestration/engine-calls")) continue;
    found.set(name, name.endsWith(".sqlite") ? "<sqlite>" : readFileSync(path, "latin1"));
  }
  return found;
}

function box(t: test.TestContext, spec: string) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "launch-flags-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    HOME: cwd,
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    _AO_HANDED_OFF: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_LEDGER_CACHE: "0",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]): string => {
    const run = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { cwd, env, encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  const put = (name: string, text: string) => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  };
  put(".config/agent-orchestration/assets.yaml", assets);
  put("custom/assets.yaml", assets);
  put(".local/state/agent-orchestration/host-id", "11111111111111111111111111111111\n");
  put(".agents/orchestration.md", "- Repo-name: orchard\n");
  put("brief.txt", inputs);
  put("task.launch.yaml", spec);
  git("init", "-q");
  git("add", "brief.txt");
  git("commit", "-qm", "one");
  const first = git("rev-parse", "HEAD");
  git("commit", "-qm", "two", "--allow-empty");
  const context = {
    cwd,
    env,
    assetsPath: join(cwd, ".config/agent-orchestration/assets.yaml"),
    repoRoot: cwd,
  };
  return { cwd, env, first, second: git("rev-parse", "HEAD"), context };
}
type Box = ReturnType<typeof box>;

/** Run Python, roll its writes back, run the port from the same state, and compare. */
function compare(ctx: Box, args: readonly string[]) {
  const { cwd, env, context } = ctx;
  const before = files(cwd);
  const restore = () => {
    for (const name of files(cwd).keys()) if (!before.has(name)) rmSync(join(cwd, name));
    for (const [name, text] of before)
      if (text !== "<sqlite>") writeFileSync(join(cwd, name), text, "latin1");
  };
  const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd,
    env: { ...env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  const expected = files(cwd);
  restore();
  const previous = process.cwd();
  process.chdir(cwd);
  let result;
  try {
    result = runLaunch(args, context);
  } finally {
    process.chdir(previous);
  }
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.equal(result.exitCode, py.status, py.stdout + py.stderr);
  assert.equal(masked(result.stdout), masked(py.stdout));
  assert.equal(masked(result.stderr), masked(py.stderr));
  const actual = files(cwd);
  assert.deepEqual([...actual.keys()], [...expected.keys()]);
  for (const [name, text] of actual) assert.equal(masked(text), masked(expected.get(name) ?? ""));
  restore();
  return { stdout: result.stdout, exitCode: result.exitCode, files: actual };
}

const base = ["task.launch.yaml", "--now", NOW];
const lock = ".config/agent-orchestration/assets.yaml.lock.sqlite";

for (const [name, spec, args] of [
  ["compiled", implementer, []],
  ["preview", implementer, ["--print-brief", "--harness", "t3"]],
  ["manual", manual, []],
  ["codex", manual, ["--harness", "codex"]],
  ["refused execution", manual, ["--codex-profile", "p"]],
  ["invalid spec", "role: implementer\n", []],
] as const) {
  await test("--no-probe matches Python and leaves the probe lock alone: " + name, (t) => {
    const ran = compare(box(t, spec), [...base, "--no-probe", ...args]);
    assert.equal(ran.files.has(lock), false);
  });
}

for (const [name, spec, args] of [
  ["relative compiled", implementer, ["--assets", "custom/assets.yaml"]],
  ["relative manual", manual, ["--assets=custom/assets.yaml", "--no-probe"]],
  ["preview", implementer, ["--assets", "custom/assets.yaml", "--print-brief", "--harness", "t3"]],
  [
    "orchestrator",
    manual.replace("role: implementer", "role: orchestrator"),
    ["--assets", "custom/assets.yaml", "--no-probe"],
  ],
  ["invalid spec", "role: implementer\n", ["--assets", "custom/assets.yaml"]],
  ["missing spec", manual, ["--assets", "custom/assets.yaml", "--harness", "t3"]],
] as const) {
  await test("--assets matches Python: " + name, (t) => {
    const ctx = box(t, spec);
    const argv =
      name === "missing spec" ? ["absent", ...base.slice(1), ...args] : [...base, ...args];
    compare(ctx, argv);
  });
}

for (const [name, spec, args] of [
  ["parent", implementer, ["--parent", "thread-1"]],
  ["empty parent", implementer, ["--parent="]],
  ["ignored parent", manual, ["--parent", "thread-1"]],
  ["doc review", implementer, ["--doc-review"]],
  ["no doc review", implementer, ["--no-doc-review", "--paths", "docs/a.md"]],
  ["review not required", implementer, ["--review-required", "no"]],
  ["review required", implementer, ["--review-required=yes"]],
  ["reviewer docs", reviewer, ["--doc-review", "--review-required", "no"]],
] as const) {
  await test("brief flags match Python: " + name, (t) => {
    const ran = compare(box(t, spec), [...base, "--no-probe", ...args]);
    assert.equal(ran.exitCode, 0, ran.stdout);
  });
}

const orchestrator = manual.replace("role: implementer", "role: orchestrator");
const current = "# Wave\n\n## Current state\n\n- State: running\n- Owner: coordinator\n";
const items =
  "\n| ID | Item | State | Needs owner |\n| --- | --- | --- | --- |\n| a1 | First | queued | no |\n";
for (const [name, spec, plan, text] of [
  ["a managed plan", orchestrator, "board/plan.md", current],
  ["a multi-item plan", orchestrator + "multi_item: true\n", "board/plan.md", current + items],
  ["a plan outside the board", orchestrator, "plan.md", current],
] as const) {
  await test("--plans-dir matches Python with " + name, (t) => {
    const ctx = box(t, spec + `plan: ${plan}\n`);
    mkdirSync(join(ctx.cwd, "board"));
    writeFileSync(join(ctx.cwd, plan), text);
    const ran = compare(ctx, [...base, "--plans-dir", join(ctx.cwd, "board"), "--no-probe"]);
    if (name !== "a plan outside the board") {
      assert.equal(ran.exitCode, 0, ran.stdout);
      assert.ok(ran.files.get("task.payload.json")?.includes("--plans-dir") === true);
    }
  });
}

await test("--plans-dir matches Python with a pause on the board and no plan", (t) => {
  const ctx = box(t, implementer);
  mkdirSync(join(ctx.cwd, "board"));
  writeFileSync(
    join(ctx.cwd, "board/held.md"),
    current + `\n<!-- orch:paused {"plan":{"at":"2030-03-01T00:00:00+00:00"}} -->\n`,
  );
  compare(ctx, [...base, "--plans-dir", join(ctx.cwd, "board"), "--no-probe", "--ref", "prune"]);
});

for (const ref of ["916", "#916", "pr-916", "0"]) {
  for (const [role, spec] of [
    ["implementer", implementer],
    ["reviewer", reviewer],
    ["orchestrator", implementer.replace("role: implementer", "role: orchestrator")],
  ] as const) {
    await test(`a numbered ref matches Python: ${ref} ${role}`, (t) => {
      const ran = compare(box(t, spec), [...base, "--ref", ref]);
      assert.equal(ran.exitCode, 0, ran.stdout);
    });
  }
}

await test("a numbered ref the ledger spells another way stays in Python and writes nothing", (t) => {
  const ctx = box(t, implementer);
  for (const other of ["pr-916", "github.com/o/r#916", "o/r#916"]) {
    const row = {
      ts: "2030-03-01T12:00:00+00:00",
      event: "review-round",
      repo: "orchard",
      ref: other,
      base: ctx.first,
      head: ctx.second,
      result: "findings",
      finding_classes: { security: 1 },
    };
    writeFileSync(
      join(ctx.cwd, ".config/agent-orchestration/ledger.jsonl"),
      JSON.stringify(row) + "\n",
    );
    const before = files(ctx.cwd);
    assert.equal(runLaunch([...base, "--ref", "916"], ctx.context).status, "defer", other);
    assert.deepEqual(files(ctx.cwd), before);
  }
});

const heads = {
  older: (ctx: Box) => ctx.first,
  "upper case": (ctx: Box) => ctx.second.toUpperCase(),
  empty: () => "",
  abbreviated: (ctx: Box) => ctx.first.slice(0, 12),
  unknown: () => "0".repeat(40),
  name: () => "HEAD~1",
};
for (const [name, head] of Object.entries(heads)) {
  for (const extra of [[], ["--ref", "task-a"], ["--print-brief", "--harness", "t3"]]) {
    await test(`--head matches Python: ${name} ${extra.join(" ")}`, (t) => {
      const ctx = box(t, reviewer);
      const value = head(ctx);
      const ran = compare(ctx, [...base, "--no-probe", "--head", value, ...extra]);
      const refused = ["abbreviated", "unknown", "name"].includes(name);
      assert.equal(ran.exitCode, refused ? 1 : 0, ran.stdout);
    });
  }
}

for (const [name, record] of [
  ["a managed plan", "\n"],
  ["a paused plan", '<!-- orch:paused {"plan":{"at":"2030-03-01T00:00:00+00:00"}} -->\n'],
] as const) {
  await test("--assets matches Python with " + name, (t) => {
    const ctx = box(t, implementer + "plan: plan.md\n");
    writeFileSync(join(ctx.cwd, "plan.md"), "# Plan\n\n## Current state\n\nDone.\n" + record);
    compare(ctx, [...base, "--assets", "custom/assets.yaml", "--no-probe"]);
  });
}

await test("--head with review history, and on a role that ignores it", (t) => {
  const ctx = box(t, reviewer);
  const row = {
    ts: "2030-03-01T12:00:00+00:00",
    event: "review-round",
    repo: "orchard",
    ref: "task-a",
    base: ctx.first,
    head: ctx.second,
    result: "findings",
    finding_classes: { security: 1 },
  };
  writeFileSync(
    join(ctx.cwd, ".config/agent-orchestration/ledger.jsonl"),
    JSON.stringify(row) + "\n",
  );
  compare(ctx, [...base, "--head", ctx.first, "--ref", "task-a"]);
  writeFileSync(join(ctx.cwd, "task.launch.yaml"), implementer);
  compare(ctx, [...base, "--head=not-a-commit"]);
});

await test("values Python would expand or reject still defer and write nothing", (t) => {
  const ctx = box(t, implementer);
  const before = files(ctx.cwd);
  for (const args of [
    ["--assets", ""],
    ["--assets", "~/assets.yaml"],
    ["--assets", "custom/../custom/assets.yaml"],
    ["--plans-dir", "plans"],
    ["--head", "-x"],
    ["--parent", "bad thread"],
    ["--review-required", "maybe"],
    ["--doc-review", "--no-doc-review"],
    ["--no-probe=1"],
  ]) {
    const result = runLaunch([...base, ...args], ctx.context);
    assert.equal(result.status, "defer", args.join(" "));
  }
  assert.deepEqual(files(ctx.cwd), before);
});
