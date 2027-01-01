import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";

import { evaluateMarker, readGitBlobs, runEngineMarker } from "./engine-marker.ts";
import { runGates } from "./fast-gates.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "./process-timeout.fixture.ts";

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
    "engine/package.json": '{"name":"agent-orchestration-engine","type":"module"}\n',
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

  git(root, "checkout", "-qb", "pr/only-docs-on-other", newMain);
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v3-env-distinguish";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "change without marker on newMain");
  git(root, "update-ref", "refs/remotes/origin/main", newMain);
  const envPass = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root], {
    encoding: "utf8",
    env: { ...process.env, CANDIDATE_BASE: forkPoint },
  });
  assert.equal(envPass.status, 0, envPass.stderr || envPass.stdout);
  const withoutEnv = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root], {
    encoding: "utf8",
    env: { ...process.env, CANDIDATE_BASE: "" },
  });
  assert.equal(withoutEnv.status, 1);

  const zeroBase = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root], {
    encoding: "utf8",
    env: { ...process.env, CANDIDATE_BASE: "0".repeat(40) },
  });
  assert.equal(zeroBase.status, 1);
});

void test("merge_group accepts two concurrent engine PRs in one group and a stacked second group", (t) => {
  const root = initFixtureRepo(t);
  const forkPoint = git(root, "rev-parse", "HEAD");

  git(root, "checkout", "-qb", "pr/one", forkPoint);
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v2-one";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "pr one binary change");
  const oneMarker = runEngineMarker(root, { check: false, baseRef: forkPoint });
  assert.equal(oneMarker.exitCode, 0);
  const m1 = oneMarker.output.split("/").at(-1) ?? "";
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");

  git(root, "checkout", "-qb", "pr/two", forkPoint);
  writeFiles(root, {
    "engine/src/extra.ts": "export const extra = 42;\n",
    "engine/src/native.ts":
      'import { main } from "./main.ts";\nimport { extra } from "./extra.ts";\nvoid main(); void extra;\n',
  });
  git(root, "add", ".");
  git(root, "commit", "-qm", "pr two binary change");
  const twoMarker = runEngineMarker(root, { check: false, baseRef: forkPoint });
  assert.equal(twoMarker.exitCode, 0);
  const m2 = twoMarker.output.split("/").at(-1) ?? "";
  assert.notEqual(m1, m2);
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");

  git(root, "checkout", "-qb", "queue/group-1", forkPoint);
  git(root, "merge", "--no-edit", "-q", "pr/one");
  const group1Head = git(root, "rev-parse", "HEAD");
  const check1 = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root], {
    encoding: "utf8",
    env: { ...process.env, CANDIDATE_BASE: forkPoint },
  });
  assert.equal(check1.status, 0, check1.stderr || check1.stdout);

  git(root, "checkout", "-qb", "queue/group-2", group1Head);
  git(root, "merge", "--no-edit", "-q", "pr/two");
  const stackedEval = evaluateMarker(root, { baseRef: group1Head });
  assert.equal(stackedEval.status, "ok");
  assert.notEqual(stackedEval.headHash, m1);
  assert.notEqual(stackedEval.headHash, m2);
  const check2 = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root], {
    encoding: "utf8",
    env: { ...process.env, CANDIDATE_BASE: group1Head },
  });
  assert.equal(check2.status, 0, check2.stderr || check2.stdout);

  git(root, "checkout", "-qb", "queue/combined", forkPoint);
  git(root, "merge", "--no-edit", "-q", "pr/one");
  git(root, "merge", "--no-edit", "-q", "pr/two");
  const combinedEval = evaluateMarker(root, { baseRef: forkPoint });
  assert.equal(combinedEval.status, "ok");
  assert.notEqual(combinedEval.headHash, m1);
  assert.notEqual(combinedEval.headHash, m2);
  const checkCombined = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root], {
    encoding: "utf8",
    env: { ...process.env, CANDIDATE_BASE: forkPoint },
  });
  assert.equal(checkCombined.status, 0, checkCombined.stderr || checkCombined.stdout);
});

void test("a land-queue batch of two engine PRs is checked against origin/main", (t) => {
  const root = initFixtureRepo(t);
  const main = git(root, "rev-parse", "HEAD");
  // PR branches carry their own marker (tests/test_workflow_call.py has the repo.py half of this batch).
  const batch = (name: string, markers: "own" | "none" | "invalid"): string => {
    const edits = [
      { "engine/src/main.ts": `export const main = () => "${name}";\n` },
      { "engine/src/native.ts": 'import { main } from "./main.ts";\nvoid main(); void 2;\n' },
    ];
    for (const [index, files] of edits.entries()) {
      git(root, "checkout", "-qb", `${name}/pr-${index}`, main);
      writeFiles(root, files);
      git(root, "add", ".");
      git(root, "commit", "-qm", `engine PR ${index}`);
      if (markers === "own")
        assert.equal(runEngineMarker(root, { check: false, baseRef: main }).exitCode, 0);
      if (markers === "invalid")
        writeFiles(root, { [`skills/agent-orchestration/engine-changes/not-hex-${index}`]: "" });
      git(root, "add", ".");
      if (markers !== "none") git(root, "commit", "-qm", "marker");
    }
    git(root, "checkout", "-qb", `land/${name}`, main);
    for (const index of edits.keys())
      git(root, "merge", "-q", "--no-ff", "-m", `M${index + 1}`, `${name}/pr-${index}`);
    assert.equal(git(root, "rev-parse", "HEAD~2"), main);
    return git(root, "rev-parse", "HEAD");
  };
  for (const [name, markers, status] of [
    ["both", "own", 0],
    ["missing", "none", 1],
    ["invalid", "invalid", 1],
  ] as const) {
    const head = batch(name, markers);
    for (const args of [
      ["--base", main],
      ["--base", main, "--head", head],
    ]) {
      const checked = spawnSync(
        process.execPath,
        [MARKER_CLI, "--check", "--root", root, ...args],
        { encoding: "utf8" },
      );
      assert.equal(checked.status, status, `${name}: ${checked.stderr}${checked.stdout}`);
    }
  }
});

void test("a sealed batch holds exactly the marker of its engine, whatever its pull requests carried", (t) => {
  const root = initFixtureRepo(t);
  const dir = "skills/agent-orchestration/engine-changes";
  writeFiles(root, { [`${dir}/${"a".repeat(16)}`]: "" });
  git(root, "add", ".");
  git(root, "commit", "-qm", "legacy marker on main");
  const base = git(root, "rev-parse", "HEAD");
  const branch = (name: string, files: Record<string, string>) => {
    git(root, "checkout", "-qb", name, base);
    writeFiles(root, files);
    git(root, "add", ".");
    git(root, "commit", "-qm", name);
  };
  branch("pr/one", {
    "engine/src/main.ts": 'export const main = () => "one";\n',
    [`${dir}/${"1".repeat(16)}`]: "",
  });
  branch("pr/two", { "engine/src/native.ts": "void 2;\n", [`${dir}/${"2".repeat(16)}`]: "" });
  branch("pr/docs", { "docs/one.md": "one\n" });
  branch("pr/rules", { "engine/tooling/engine-source-hash.ts": "export const rules = 2;\n" });

  const land = (...names: string[]) => {
    git(root, "checkout", "-q", "--detach", base);
    for (const name of names) git(root, "merge", "-q", "--no-ff", "-m", name, name);
  };
  const seal = (files: Record<string, string>) => {
    rmSync(join(root, dir), { recursive: true, force: true });
    writeFiles(root, files);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "seal");
  };
  const marker = (name: string) => ({ [`${dir}/${name}`]: "" });
  const full = () => evaluateMarker(root, { baseRef: base }).headFullHash;
  const check = () =>
    runEngineMarker(root, { check: true, mergeGroup: true, baseRef: base, headRef: "HEAD" });
  const rejected = /must hold only .*engine-changes\/[0-9a-f]{64}, as an empty file/u;
  const notSeal = /is not a seal/u;

  for (const names of [["pr/one", "pr/two"], ["pr/one"], ["pr/docs"]]) {
    land(...names);
    const hash = full();
    seal(marker(hash));
    assert.deepEqual(check(), { exitCode: 0, output: "" }, names.join());
  }

  const cases: [string, (hash: string) => Record<string, string>, RegExp][] = [
    ["another hash", () => marker("b".repeat(64)), rejected],
    ["short name", (hash) => marker(hash.slice(0, 16)), rejected],
    ["second marker", (hash) => ({ ...marker(hash), ...marker("c".repeat(64)) }), rejected],
    ["one byte outside", (hash) => ({ ...marker(hash), "README.md": "x" }), notSeal],
    ["non-empty marker", (hash) => ({ [`${dir}/${hash}`]: "x" }), notSeal],
    ["non-hex name", () => marker("not-hex"), notSeal],
  ];
  for (const [label, files, message] of cases) {
    land("pr/one", "pr/two");
    seal(files(full()));
    const checked = check();
    assert.equal(checked.exitCode, 1, label);
    assert.match(checked.output, message, label);
  }
  land("pr/one", "pr/two");
  rmSync(join(root, dir), { recursive: true, force: true });
  mkdirSync(join(root, dir), { recursive: true });
  symlinkSync("../SKILL.md", join(root, dir, full()));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "symlink seal");
  assert.match(check().output, notSeal);

  land("pr/rules", "pr/one");
  seal(marker("d".repeat(64)));
  assert.equal(check().exitCode, 0);
  land("pr/rules", "pr/one");
  seal(marker("d".repeat(16)));
  assert.equal(check().exitCode, 1);

  for (const names of [["pr/one", "pr/two"], ["pr/docs"]]) {
    const tails: [string, Record<string, string>][] = [
      ["two seals", marker("e".repeat(64))],
      ["seal then commit", { "README.md": "late\n" }],
    ];
    for (const [label, second] of tails) {
      land(...names);
      seal(marker(full()));
      writeFiles(root, second);
      git(root, "add", "-A");
      git(root, "commit", "-qm", label);
      const checked = check();
      assert.equal(checked.exitCode, 1, `${names.join()}: ${label}`);
      assert.match(checked.output, /^malformed batch tail: 2 one-parent commits/u, label);
    }
  }
});

void test("a merge_group batch needs a marker from every engine PR; other shapes keep the single range", (t) => {
  const root = initFixtureRepo(t);
  const base = git(root, "rev-parse", "HEAD");
  const branch = (name: string, from: string, file: string, marker: boolean) => {
    git(root, "checkout", "-qb", name, from);
    writeFiles(root, { [file]: `{"changed by":"${name}"}\n` });
    git(root, "add", ".");
    git(root, "commit", "-qm", name);
    if (!marker) return;
    assert.equal(runEngineMarker(root, { baseRef: from }).exitCode, 0);
    git(root, "add", ".");
    git(root, "commit", "-qm", `${name} marker`);
  };
  const cross = (name: string) => `engine/tooling/cross/${name}.json`;
  branch("one", base, cross("one"), true);
  branch("two", base, cross("two"), true);
  branch("bare", base, cross("bare"), false);
  branch("docs", base, "README.md", false);
  branch("stacked", "one", cross("stacked"), true);
  branch("stacked-bare", "one", cross("stacked-bare"), false);
  git(root, "checkout", "-qb", "undo", "one");
  git(root, "rm", "-q", cross("one"));
  git(root, "commit", "-qm", "undo");

  const check = (event: string, ...args: string[]) =>
    spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root, "--base", base, ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_EVENT_NAME: event },
    });
  const cases: [string[], number][] = [
    [["one", "two"], 0],
    [["one", "docs"], 0],
    [["one", "stacked"], 0],
    [["one", "bare"], 1],
    [["bare", "one"], 1],
    [["one", "stacked-bare"], 1],
    [["one", "undo"], 1],
    [["one"], 0],
    [["bare"], 1],
  ];
  for (const [names, status] of cases) {
    const label = names.join("+");
    git(root, "checkout", "-q", "--detach", base);
    for (const name of names) git(root, "merge", "--no-ff", "--no-edit", "-q", name);
    const queued = check("merge_group");
    assert.equal(queued.status, status, `${label}: ${queued.stdout}${queued.stderr}`);
    assert.equal(check("", "--merge-group").status, status, label);
    if (names.length === 1) continue;
    if (status === 1) assert.match(queued.stdout, /^merge [0-9a-f]{12} changes the engine/u);
    assert.equal(check("pull_request").status, 0, `${label} on a pull request`);
  }

  git(root, "checkout", "-q", "--detach", base);
  for (const name of ["one", "bare"]) git(root, "merge", "--no-ff", "--no-edit", "-q", name);
  const events: [string, string, number][] = [
    ["merge_group", base, 1],
    ["workflow_dispatch", base, 1],
    ["schedule", base, 1],
    ["workflow_dispatch", "", 0],
    ["workflow_dispatch", "main", 0],
    ["schedule", base.slice(0, 12), 0],
    ["pull_request", base, 0],
    ["push", base, 0],
    ["", base, 0],
  ];
  const wrong = events.filter(([event, candidate, status]) => {
    const run = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", root], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_EVENT_NAME: event, CANDIDATE_BASE: candidate },
    });
    return run.status !== status;
  });
  assert.deepEqual(wrong, [], "only landing events with a full base SHA check each merge");

  git(root, "checkout", "-q", "--detach", base);
  for (const name of ["one", "bare"]) {
    git(root, "merge", "--squash", "-q", name);
    git(root, "commit", "-qm", `squash ${name}`);
  }
  assert.equal(check("merge_group").status, 0, "squash commits keep the single range");
});

void test("revert of A after B merged passes in full and shallow (--depth 1) clones; non-empty markers never count", (t) => {
  const root = initFixtureRepo(t);
  git(root, "checkout", "-qb", "main-a", "main");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v-a";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "commit A");
  const runA = runEngineMarker(root, { check: false, baseRef: "origin/main" });
  assert.equal(runA.exitCode, 0);
  const markerA = runA.output;
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");
  const commitA = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", commitA);

  writeFiles(root, {
    "engine/src/other.ts": "export const other = 1;\n",
    "engine/src/native.ts":
      'import { main } from "./main.ts";\nimport { other } from "./other.ts";\nvoid main(); void other;\n',
  });
  git(root, "add", ".");
  git(root, "commit", "-qm", "commit B");
  const runB = runEngineMarker(root, { check: false, baseRef: "origin/main" });
  assert.equal(runB.exitCode, 0);
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");
  const commitB = git(root, "rev-parse", "HEAD");
  git(root, "branch", "-f", "main", commitB);
  git(root, "update-ref", "refs/remotes/origin/main", commitB);

  git(root, "checkout", "-qb", "revert/a-after-b", commitB);
  git(root, "revert", "--no-edit", commitA);
  assert.equal(existsSync(join(root, markerA)), false);
  const fullRevert = evaluateMarker(root, { baseRef: "origin/main" });
  assert.equal(fullRevert.status, "ok");

  const shallow = mkdtempSync(join(tmpdir(), "engine-marker-shallow-"));
  t.after(() => rmSync(shallow, { recursive: true, force: true }));
  execFileSync("git", [
    "clone",
    "--quiet",
    "--depth",
    "1",
    "--branch",
    "main",
    "--no-local",
    `file://${root}`,
    shallow,
  ]);
  git(shallow, "config", "user.email", "test@example.invalid");
  git(shallow, "config", "user.name", "Test");
  git(shallow, "checkout", "-qb", "revert/shallow-a");
  writeFiles(shallow, { "engine/src/main.ts": 'export const main = () => "v1";\n' });
  rmSync(join(shallow, markerA));
  git(shallow, "add", "-A");
  git(shallow, "commit", "-qm", "revert A in shallow clone");
  const shallowEval = evaluateMarker(shallow, { baseRef: "origin/main" });
  assert.equal(shallowEval.status, "ok");
  assert.equal(shallowEval.headHash, fullRevert.headHash);
  const shallowCli = spawnSync(process.execPath, [MARKER_CLI, "--check", "--root", shallow], {
    encoding: "utf8",
  });
  assert.equal(shallowCli.status, 0, shallowCli.stderr || shallowCli.stdout);

  git(root, "checkout", "-qb", "feat/nonempty", commitB);
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v3";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "third change");
  const thirdEval = evaluateMarker(root, { baseRef: "origin/main" });
  assert.equal(thirdEval.status, "missing");
  writeFiles(root, { [thirdEval.markerPath]: "not-empty\n" });
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");

  const bogusMarker = "skills/agent-orchestration/engine-changes/abcdef0123456789";
  git(root, "checkout", "-qb", "main-with-nonempty", commitB);
  writeFiles(root, { [bogusMarker]: "non-empty-payload\n" });
  git(root, "add", ".");
  git(root, "commit", "-qm", "add non-empty file");
  const baseWithNonEmpty = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-qb", "feat/remove-nonempty", baseWithNonEmpty);
  rmSync(join(root, bogusMarker));
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v4";\n' });
  git(root, "add", "-A");
  git(root, "commit", "-qm", "remove non-empty file and change binary");
  assert.equal(evaluateMarker(root, { baseRef: baseWithNonEmpty }).status, "missing");
});

void test("F3/F5/F7/F8/F9: symlinked dirs, 100755/unreadable/non-hex/dir markers, write fail-closed, readGitBlobs, two-commit revert, uncommitted note", (t) => {
  const root = initFixtureRepo(t);
  git(root, "checkout", "-qb", "feat/security");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v-sec";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "binary change");
  const missingEval = evaluateMarker(root, { baseRef: "origin/main" });
  assert.equal(missingEval.status, "missing");

  writeFiles(root, {
    "skills/agent-orchestration/engine-changes/not-a-hex-name": "",
    "skills/agent-orchestration/engine-changes/deadbeef": "",
  });
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");
  rmSync(join(root, "skills/agent-orchestration/engine-changes"), { recursive: true, force: true });

  mkdirSync(join(root, missingEval.markerPath), { recursive: true });
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");
  const dirWrite = runEngineMarker(root, { check: false, baseRef: "origin/main" });
  assert.equal(dirWrite.exitCode, 2);
  assert.match(dirWrite.output, /remove/u);
  rmSync(join(root, "skills/agent-orchestration/engine-changes"), { recursive: true, force: true });

  writeFiles(root, { [missingEval.markerPath]: "junk\n" });
  const junkWrite = runEngineMarker(root, { check: false, baseRef: "origin/main" });
  assert.equal(junkWrite.exitCode, 2);
  assert.match(junkWrite.output, /remove/u);
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");
  rmSync(join(root, missingEval.markerPath));

  const outsideDir = mkdtempSync(join(tmpdir(), "engine-marker-outside-"));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const outsideTarget = join(outsideDir, "escaped-marker");
  symlinkSync(outsideTarget, join(root, missingEval.markerPath));
  const symlinkWrite = runEngineMarker(root, { check: false, baseRef: "origin/main" });
  assert.equal(symlinkWrite.exitCode, 2);
  assert.equal(existsSync(outsideTarget), false);
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");
  rmSync(join(root, "skills/agent-orchestration/engine-changes"), { recursive: true, force: true });

  const externalMarkerDir = mkdtempSync(join(tmpdir(), "engine-marker-symdir-"));
  t.after(() => rmSync(externalMarkerDir, { recursive: true, force: true }));
  writeFileSync(join(externalMarkerDir, missingEval.headHash), "");
  symlinkSync(externalMarkerDir, join(root, "skills/agent-orchestration/engine-changes"));
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");
  const symDirWrite = runEngineMarker(root, { check: false, baseRef: "origin/main" });
  assert.equal(symDirWrite.exitCode, 2);
  rmSync(join(root, "skills/agent-orchestration/engine-changes"));

  writeFiles(root, { [missingEval.markerPath]: "" });
  chmodSync(join(root, missingEval.markerPath), 0o755);
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");
  git(root, "add", ".");
  git(root, "commit", "-qm", "commit 100755 marker");
  const execCommit = git(root, "rev-parse", "HEAD");
  assert.equal(
    evaluateMarker(root, { baseRef: "origin/main", headRef: execCommit }).status,
    "missing",
  );
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");

  chmodSync(join(root, missingEval.markerPath), 0o000);
  t.after(() => {
    if (existsSync(join(root, missingEval.markerPath))) {
      chmodSync(join(root, missingEval.markerPath), 0o644);
    }
  });
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "missing");
  chmodSync(join(root, missingEval.markerPath), 0o644);
  git(root, "add", ".");
  git(root, "commit", "-qm", "fix marker to 100644");
  const validCommit = git(root, "rev-parse", "HEAD");
  assert.equal(evaluateMarker(root, { baseRef: "origin/main", headRef: validCommit }).status, "ok");
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "ok");
});

void test("F7/F8: readGitBlobs rejects missing/non-blob, two-commit revert passes, uncommitted edit prints note", (t) => {
  const root = initFixtureRepo(t);
  const treeSha = git(root, "rev-parse", "HEAD^{tree}");
  assert.throws(
    () => readGitBlobs(root, ["0".repeat(40)], new Map()),
    /missing or non-blob git object/u,
  );
  assert.throws(() => readGitBlobs(root, [treeSha], new Map()), /missing or non-blob git object/u);

  git(root, "checkout", "-qb", "feat/two-commit", "origin/main");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "two-1";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "two-commit part 1");
  const c1 = git(root, "rev-parse", "HEAD");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "two-2";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "two-commit part 2");
  assert.equal(runEngineMarker(root, { check: false, baseRef: "origin/main" }).exitCode, 0);
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");
  const c2 = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", c2);

  git(root, "checkout", "-qb", "revert/two-commit", c2);
  git(root, "revert", "--no-edit", c2);
  git(root, "revert", "--no-edit", c1);
  assert.equal(evaluateMarker(root, { baseRef: "origin/main" }).status, "ok");

  git(root, "checkout", "-qb", "feat/uncommitted", "origin/main");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "dirty-uncommitted";\n' });
  const dirtyWrite = runEngineMarker(root, { check: false, baseRef: "origin/main" });
  assert.equal(dirtyWrite.exitCode, 0);
  assert.match(dirtyWrite.output, /commit first/u);
});

void test("D3: write mode fails closed with exit 2 when headHash already exists as a valid marker in base", (t) => {
  const root = initFixtureRepo(t);
  git(root, "checkout", "-qb", "feat/v2", "main");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v2";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "v2");
  assert.equal(runEngineMarker(root, { check: false, baseRef: "origin/main" }).exitCode, 0);
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");

  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v3";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "v3");
  assert.equal(runEngineMarker(root, { check: false, baseRef: "origin/main" }).exitCode, 0);
  git(root, "add", ".");
  git(root, "commit", "--amend", "--no-edit", "-q");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");

  git(root, "checkout", "-qb", "feat/back-to-v2", "origin/main");
  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v2";\n' });
  git(root, "add", ".");
  git(root, "commit", "-qm", "edit back to v2 without removing M_v3");
  const checkRes = evaluateMarker(root, { baseRef: "origin/main" });
  assert.equal(checkRes.status, "missing");
  const writeRes = runEngineMarker(root, { check: false, baseRef: "origin/main" });
  assert.equal(writeRes.exitCode, 2);
  assert.equal(
    writeRes.output,
    `marker ${checkRes.headHash} already exists in the base: remove a superseded marker or add a change that gives a new S`,
  );
});

void test("default fast gates require an engine marker only when the source hash changes", (t) => {
  const root = initFixtureRepo(t);
  const engine = join(root, "engine");
  const base = git(root, "rev-parse", "HEAD");
  writeFiles(root, {
    "bin/pnpm": "#!/bin/sh\nexit 0\n",
    "engine/tooling/forge-call-guard.ts": "",
    "engine/tooling/clone-guard.ts": "",
    "engine/tooling/parity/node-pin-check.ts": "",
    "engine/tooling/parity/python-handoffs/check.ts": "",
    "engine/tooling/build-resolver-bundle.ts": "",
    "README.md": "# Docs only\n",
    "engine/src/main.test.ts": "export const t = 2;\n",
  });
  chmodSync(join(root, "bin/pnpm"), 0o755);
  symlinkSync(process.execPath, join(root, "bin/node"));
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(engine, "node_modules"), "dir");
  copyFileSync(MARKER_CLI, join(engine, "tooling/engine-marker.ts"));
  copyFileSync(
    resolve(import.meta.dirname, "engine-source-hash.ts"),
    join(engine, "tooling/engine-source-hash.ts"),
  );

  const check = (candidateBase = base) =>
    spawnSync(process.execPath, [resolve(import.meta.dirname, "fast-gates.ts")], {
      cwd: engine,
      env: {
        ...process.env,
        CI: "true",
        CANDIDATE_BASE: candidateBase,
        PATH: [join(root, "bin"), process.env["PATH"] ?? ""].join(delimiter),
      },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
  git(root, "add", "README.md", "engine/src/main.test.ts");
  git(root, "commit", "-qm", "change docs and tests");
  const unchanged = check();
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.match(unchanged.stdout, /^engine:marker passed$/mu);

  writeFiles(root, { "engine/src/main.ts": 'export const main = () => "v2";\n' });
  git(root, "add", "engine/src/main.ts");
  git(root, "commit", "-qm", "change binary");
  const missing = check();
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /^engine:marker failed$/mu);
  assert.match(
    missing.stderr,
    /^add skills\/agent-orchestration\/engine-changes\/[0-9a-f]{12,64}: run pnpm -C engine engine:marker$/mu,
  );

  assert.equal(runEngineMarker(root, { baseRef: base }).exitCode, 0);
  git(root, "add", "skills/agent-orchestration/engine-changes");
  git(root, "commit", "-qm", "add engine marker");
  const marked = check();
  assert.equal(marked.status, 0, marked.stderr);
  assert.match(marked.stdout, /^engine:marker passed$/mu);

  const invalid = check("invalid-candidate-base");
  assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
  assert.match(invalid.stdout, /^engine:marker failed$/mu);
  assert.match(invalid.stderr, /invalid-candidate-base/u);
});

void test("fast-gates reports warning-only would-hold=0/1/1 with exit codes 0, 1, 2 and blocks on required gates", async () => {
  const mkCmd = (code: number, msg = "") =>
    `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `${msg !== "" ? `console.log(${JSON.stringify(msg)});` : ""}process.exit(${code});`,
    )}`;
  const runCase = async (code: number, msg = "") => {
    const logs: string[] = [];
    const warns: string[] = [];
    const errs: string[] = [];
    const exitCode = await runGates(
      new Map([["engine:marker", mkCmd(code, msg)]]),
      new Set(["engine:marker"]),
      {
        log: (line) => logs.push(line),
        warn: (line) => warns.push(line),
        error: (line) => errs.push(line),
      },
    );
    return { exitCode, logs, warns, errs };
  };

  const pass = await runCase(0);
  assert.equal(pass.exitCode, 0);
  assert.ok(pass.logs.includes("engine:marker passed"));
  assert.ok(
    pass.logs.some((l) => l.includes("engine:marker would-hold=0") && l.includes("exit=0")),
  );

  const missing = await runCase(1, "add skills/agent-orchestration/engine-changes/abc");
  assert.equal(missing.exitCode, 0);
  assert.ok(missing.logs.includes("engine:marker warned"));
  assert.ok(
    missing.logs.some((l) => l.includes("engine:marker would-hold=1") && l.includes("exit=1")),
  );
  assert.ok(missing.warns.some((w) => w.includes("add skills/agent-orchestration/engine-changes")));

  const err2 = await runCase(2, "bad CANDIDATE_BASE");
  assert.equal(err2.exitCode, 0);
  assert.ok(err2.logs.includes("engine:marker warned"));
  assert.ok(
    err2.logs.some((l) => l.includes("engine:marker would-hold=1") && l.includes("exit=2")),
  );
  assert.ok(err2.warns.some((w) => w.includes("bad CANDIDATE_BASE")));

  const blockingErrs: string[] = [];
  const blockingExit = await runGates(new Map([["lint", mkCmd(1, "lint fail")]]), new Set(), {
    log: () => undefined,
    warn: () => undefined,
    error: (line) => blockingErrs.push(line),
  });
  assert.equal(blockingExit, 1);
  assert.ok(blockingErrs.some((e) => e.includes("lint fail")));
});
