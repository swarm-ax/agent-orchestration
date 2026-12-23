// The Node bundle (`scripts/engine.mjs`, #618): built from `src/native.ts`, it must answer from a
// copy of the skill folder alone exactly as the engine source does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("..", import.meta.url));
const source = join(engine, "src/native.ts");
const tree = "a".repeat(40);

const base = mkdtempSync(join(tmpdir(), "engine bundle "));
after(() => rmSync(base, { recursive: true, force: true }));
// A real install: `<home>/.claude/skills/agent-orchestration`, with no checkout around it.
const home = join(base, "home");
const skill = join(home, ".claude/skills/agent-orchestration");
cpSync(join(engine, "../skills/agent-orchestration"), skill, { recursive: true });
const bundle = join(skill, "scripts/engine.mjs");
const work = join(base, "work");
mkdirSync(work);
const assets = join(base, "assets.yaml");
writeFileSync(
  assets,
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n",
);
// `git` only: a command the engine leaves to Python fails here instead of passing by comparison.
const bin = join(base, "bin");
mkdirSync(bin);
const git = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
symlinkSync(git, join(bin, "git"));

const built = spawnSync(process.execPath, ["tooling/bundle-build.ts", bundle], {
  cwd: engine,
  encoding: "utf8",
  env: { ...process.env, AO_BUILD_ENGINE_VERSION: "1.2.3", AO_BUILD_SOURCE_TREE: tree },
});

const env = {
  HOME: home,
  PATH: bin,
  LANG: "C.UTF-8",
  AO_ENGINE: "ts",
  AO_HOST_ID: "0".repeat(32),
  AO_PYTHON_CLI: join(skill, "scripts/orch.py"),
  AGENT_ORCHESTRATION_ASSETS: assets,
};

function run(entry: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: work,
    encoding: "utf8",
    env: { ...env, ...extra },
    input: "",
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

void test("the bundle builds as one readable file", () => {
  assert.equal(built.status, 0, built.stderr);
  const lines = readFileSync(bundle, "utf8").split("\n");
  assert.ok(lines.length > 1000);
  assert.ok(Math.max(...lines.map((line) => line.length)) < 2000);
});

void test("--self-check reports the build identity and that it is the Node bundle", () => {
  const spoofed = { AO_BUILD_ENGINE_VERSION: "9.9.9", AO_BUILD_RUNTIME: "native" };
  const check = run(bundle, ["--self-check"], spoofed);
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(JSON.parse(check.stdout), {
    schema: 1,
    engine_version: "1.2.3",
    source_tree: tree,
    platform: process.platform,
    arch: process.arch,
    runtime: "node-bundle",
  });
});

const reads = [
  [
    "classify",
    ...["size", "uncertainty", "deps", "consequences", "verification", "coordination"].flatMap(
      (factor) => [`--${factor}`, "1"],
    ),
  ],
  ["surface", "--phases", "3", "--approved"],
  ["policy"],
  ["policy", "--check"],
  ["select", "--available", "codex:gpt-6-2-sol", "--complexity", "standard", "--risk", "low"],
  ["history"],
  ["report"],
  ["backlog"],
];

for (const args of reads)
  void test(`${args.slice(0, 2).join(" ")} answers as the engine source does, without Python`, () => {
    const expected = run(source, args);
    assert.doesNotMatch(expected.stderr, /python3/u);
    assert.deepEqual(run(bundle, args), expected);
  });

void test("a command left to Python runs the copied skill's script", () => {
  const PATH = process.env.PATH;
  const expected = run(source, ["classify", "--help"], { PATH });
  assert.equal(expected.status, 0, expected.stderr);
  assert.deepEqual(run(bundle, ["classify", "--help"], { PATH }), expected);
});

// Modules guarded by `import.meta.main` share the bundle's URL: none may run on import.
void test("a lifecycle hook records one row, as the engine source does", () => {
  const event = JSON.stringify({ hook_event_name: "SessionStart", session_id: "bundle-1" });
  const rows = [source, bundle].map((entry, index) => {
    const log = join(base, `events-${index}.ndjson`);
    const result = spawnSync(process.execPath, [entry, "hook", "lifecycle"], {
      cwd: work,
      env: { ...env, AO_LIFECYCLE_EVENTS_PATH: log },
      input: event,
    });
    assert.equal(result.status, 0);
    return readFileSync(log, "utf8").trim().split("\n").length;
  });
  assert.deepEqual(rows, [1, 1]);
});
