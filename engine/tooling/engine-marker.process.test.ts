import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { evaluateMarker, runEngineMarker } from "./engine-marker.ts";

const MARKER_CLI = resolve(import.meta.dirname, "engine-marker.ts");

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function initFixtureRepo(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "engine-marker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  writeFiles(root, {
    ".nvmrc": "26.15.0\n",
    ".github/workflows/native-engine.yml":
      "      - run: pip install ziglang==0.16.0\n          node-version-file: .nvmrc\n",
    ".github/workflows/engine-release.yml":
      "      - run: pip install ziglang==0.16.0\n          node-version-file: .nvmrc\n",
    "engine/package.json": '{"name":"agent-orchestration-engine"}\n',
    "engine/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "engine/pnpm-workspace.yaml": "engineStrict: true\n",
    "engine/tsconfig.json": '{"compilerOptions":{"strict":true}}\n',
    "engine/tooling/native-build.ts":
      'import { scratchRoot } from "./scratch-root.ts";\nexport const r = scratchRoot();\n',
    "engine/tooling/scratch-root.ts": 'export const scratchRoot = () => "/tmp";\n',
    "engine/tooling/cross/package.json": "{}\n",
    "engine/tooling/cross/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "engine/tooling/cross/pnpm-workspace.yaml": "engineStrict: true\n",
    "engine/src/native.ts": 'import { main } from "./main.ts";\nvoid main();\n',
    "engine/src/main.ts": 'export const main = () => "v1";\n',
    "engine/src/main.test.ts": "export const t = 1;\n",
    "skills/agent-orchestration/SKILL.md": "---\nname: agent-orchestration\n---\n",
  });
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return root;
}

void test("write mode creates an empty hex marker idempotently and --check enforces exact output", (t) => {
  const root = initFixtureRepo(t);
  git(root, "checkout", "-qb", "feat/engine");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v2";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "change binary");

  const missing = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root], {
    encoding: "utf8",
  });
  assert.equal(missing.status, 1, missing.stderr);
  const lines = missing.stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  const match =
    /^add (skills\/agent-orchestration\/engine-changes\/([0-9a-f]{12,64})): run pnpm -C engine engine:marker$/u.exec(
      lines[0] ?? "",
    );
  assert.ok(match, `unexpected check line: ${lines[0] ?? ""}`);
  const markerRel = match[1] ?? "";
  assert.equal(existsSync(join(root, markerRel)), false);

  const wrote = spawnSync(process.execPath, [MARKER_CLI, "--root", root], { encoding: "utf8" });
  assert.equal(wrote.status, 0, wrote.stderr);
  assert.equal(existsSync(join(root, markerRel)), true);
  assert.equal(statSync(join(root, markerRel)).size, 0);

  const second = spawnSync(process.execPath, [MARKER_CLI, "--root", root], { encoding: "utf8" });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(statSync(join(root, markerRel)).size, 0);

  const passed = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root], {
    encoding: "utf8",
  });
  assert.equal(passed.status, 0, passed.stderr);
});

void test("renaming a test does not change S; Dependabot lockfile bump without marker fails --check", (t) => {
  const root = initFixtureRepo(t);
  git(root, "checkout", "-qb", "chore/test-rename");
  git(root, "mv", "engine/src/main.test.ts", "engine/src/main-renamed.test.ts");
  git(root, "commit", "-qm", "rename test");
  const testResult = evaluateMarker(root, { baseRef: "origin/main" });
  assert.equal(testResult.status, "unchanged");
  assert.equal(testResult.headHash, testResult.baseHash);

  git(root, "checkout", "-qb", "dependabot/lockfile", "origin/main");
  writeFiles(root, { "engine/pnpm-lock.yaml": "lockfileVersion: '9.0'\n# dep bump\n" });
  git(root, "add", ".");
  git(root, "commit", "-qm", "bump lockfile");
  const depCheck = evaluateMarker(root, { baseRef: "origin/main" });
  assert.equal(depCheck.status, "missing");
  assert.match(
    depCheck.message ?? "",
    /^add skills\/agent-orchestration\/engine-changes\/[0-9a-f]{12,64}: run pnpm -C engine engine:marker$/u,
  );
});

void test("revert returns the previous S; immediate revert passes while late revert after cleanup requires a marker", (t) => {
  const root = initFixtureRepo(t);
  const baseEval = evaluateMarker(root, { baseRef: "origin/main" });
  const initialS = baseEval.headHash;

  git(root, "checkout", "-qb", "feat/change");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v2";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "edit engine");
  const wrote = runEngineMarker(root, { check: false, baseRef: "origin/main" });
  assert.equal(wrote.exitCode, 0);
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");
  const changedCommit = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", changedCommit);

  git(root, "checkout", "-qb", "revert/immediate", "origin/main");
  git(root, "revert", "--no-edit", changedCommit);
  const immediate = evaluateMarker(root, { baseRef: "origin/main" });
  assert.equal(immediate.headHash, initialS);
  assert.equal(immediate.status, "ok");

  git(root, "checkout", "-qb", "release/cleanup", changedCommit);
  rmSync(join(root, "skills/agent-orchestration/engine-changes"), { recursive: true, force: true });
  git(root, "add", "-A");
  git(root, "commit", "-qm", "release clears markers");
  const releaseCommit = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", releaseCommit);

  git(root, "checkout", "-qb", "revert/late", "origin/main");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v1";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "late revert");
  const late = evaluateMarker(root, { baseRef: "origin/main" });
  assert.equal(late.headHash, initialS);
  assert.equal(late.status, "missing");
});

void test("merge_group and stale PRs behind main do not fail for other people's merges", (t) => {
  const root = initFixtureRepo(t);
  const forkPoint = git(root, "rev-parse", "HEAD");

  git(root, "checkout", "-qb", "pr/other", forkPoint);
  writeFiles(root, {
    "engine/src/other.ts": "export const other = 1;\n",
    "engine/src/native.ts":
      'import { main } from "./main.ts";\nimport { other } from "./other.ts";\nvoid main(); void other;\n',
  });
  git(root, "add", ".");
  git(root, "commit", "-qm", "other engine PR");
  assert.equal(runEngineMarker(root, { check: false, baseRef: "origin/main" }).exitCode, 0);
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");
  const newMain = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", newMain);

  git(root, "checkout", "-qb", "pr/docs-behind", forkPoint);
  writeFiles(root, {
    "skills/agent-orchestration/SKILL.md": "---\nname: agent-orchestration\n---\ndoc edit\n",
  });
  git(root, "add", ".");
  git(root, "commit", "-qm", "doc only behind main");
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "unchanged");

  git(root, "checkout", "-qb", "queue/docs-group", newMain);
  git(root, "merge", "--no-edit", "-q", "pr/docs-behind");
  assert.equal(evaluateMarker(root, { baseRef: newMain }).status, "unchanged");

  git(root, "checkout", "-qb", "pr/engine-behind", forkPoint);
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v2-behind";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "stale engine PR");
  assert.equal(runEngineMarker(root, { check: false, baseRef: forkPoint }).exitCode, 0);
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");

  git(root, "checkout", "-qb", "queue/engine-group", newMain);
  git(root, "merge", "--no-edit", "-q", "pr/engine-behind");
  const queued = evaluateMarker(root, { baseRef: newMain });
  assert.equal(queued.status, "ok");
  assert.notEqual(queued.headHash, queued.baseHash);

  const viaEnv = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root], {
    encoding: "utf8",
    env: { ...process.env, CANDIDATE_BASE: newMain },
  });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
});

void test("non-empty marker files and non-revert marker deletions do not satisfy --check", (t) => {
  const root = initFixtureRepo(t);
  git(root, "checkout", "-qb", "feat/first");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v2";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "first change");
  const firstRun = runEngineMarker(root, { check: false, baseRef: "origin/main" });
  assert.equal(firstRun.exitCode, 0);
  const firstMarker = firstRun.output;
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");

  git(root, "checkout", "-qb", "feat/nonempty", "origin/main");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v3";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "third change");
  const thirdEval = evaluateMarker(root, { baseRef: "origin/main" });
  assert.equal(thirdEval.status, "missing");
  writeFiles(root, { [thirdEval.markerPath]: "not-empty\n" });
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");

  git(root, "checkout", "-qb", "feat/delete-mismatch", "origin/main");
  rmSync(join(root, firstMarker));
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v4-not-revert";\n' });
  git(root, "add", "-A");
  git(root, "commit", "-qm", "delete old marker with new binary");
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");
});

void test("fast-gates wires engine:marker as warning-only with a would-hold counter", () => {
  const fastGatesSource = readFileSync(resolve(import.meta.dirname, "fast-gates.ts"), "utf8");
  assert.match(fastGatesSource, /engine-marker\.ts --check/u);
  assert.match(fastGatesSource, /would-hold=/u);
});
