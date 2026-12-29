import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import { ENGINE_INPUT_FILES } from "./build-identity.ts";
import {
  SOURCE_HASH_INPUTS,
  computeSourceHash,
  walkClosure,
  type RepoSnapshot,
} from "./engine-source-hash.ts";
import {
  CROSS_WORKFLOW_PATHS,
  HOST_CLOSURE_ENTRIES,
  HOST_TEST_EXACT,
  HOST_TEST_PREFIXES,
  decideNativeSelection,
  extractNativeTests,
  selectNativeJobs,
} from "./native-source-selection.ts";

const NATIVE_TESTS_FIXTURE = new Set(["engine/src/core/policy-native.process.test.ts"]);
const HOST_CLOSURE_FIXTURE = new Set([
  "engine/tooling/projection-parity.ts",
  "engine/tooling/projection-queries.ts",
  "engine/tooling/daemon-fixture.ts",
]);

void test("decideNativeSelection table covers equal, different, host inputs, workflow paths, and fail-closed errors", () => {
  const cases: readonly [
    string,
    Parameters<typeof decideNativeSelection>[0],
    { run_suite: "true" | "false"; run_host: "true" | "false"; run_cross: "true" | "false" },
  ][] = [
    [
      "equal S and unrelated engine test/docs skips both",
      {
        baseHash: "aaa",
        headHash: "aaa",
        changedPaths: [
          "engine/README.md",
          "engine/src/commands/review/other.process.test.ts",
          "engine/tooling/test-timing/weights.d/slow.json",
          "skills/agent-orchestration/engine-changes/0123456789abcdef",
          "skills/agent-orchestration/references/review.md",
        ],
        priorHost: false,
        nativeTests: NATIVE_TESTS_FIXTURE,
        hostClosure: HOST_CLOSURE_FIXTURE,
      },
      { run_suite: "false", run_host: "false", run_cross: "false" },
    ],
    [
      "weights.d fragment alone does not trigger native-linux-host",
      {
        baseHash: "aaa",
        headHash: "aaa",
        changedPaths: ["engine/tooling/test-timing/weights.d/slow.json"],
        priorHost: false,
        nativeTests: NATIVE_TESTS_FIXTURE,
        hostClosure: HOST_CLOSURE_FIXTURE,
      },
      { run_suite: "false", run_host: "false", run_cross: "false" },
    ],
    [
      "different S runs host and cross",
      {
        baseHash: "aaa",
        headHash: "bbb",
        changedPaths: ["engine/src/native.ts"],
        priorHost: false,
        nativeTests: NATIVE_TESTS_FIXTURE,
        hostClosure: HOST_CLOSURE_FIXTURE,
      },
      { run_suite: "true", run_host: "true", run_cross: "true" },
    ],
    [
      "different S with priorHost skips host only",
      {
        baseHash: "aaa",
        headHash: "bbb",
        changedPaths: ["engine/src/native.ts"],
        priorHost: true,
        nativeTests: NATIVE_TESTS_FIXTURE,
        hostClosure: HOST_CLOSURE_FIXTURE,
      },
      { run_suite: "true", run_host: "false", run_cross: "true" },
    ],
    [
      "equal S with workflow edit still runs host and cross",
      {
        baseHash: "aaa",
        headHash: "aaa",
        changedPaths: [".github/workflows/native-engine.yml"],
        priorHost: false,
        nativeTests: NATIVE_TESTS_FIXTURE,
        hostClosure: HOST_CLOSURE_FIXTURE,
      },
      { run_suite: "true", run_host: "true", run_cross: "true" },
    ],
    [
      "equal S with selector edit still runs host and cross",
      {
        baseHash: "aaa",
        headHash: "aaa",
        changedPaths: ["engine/tooling/native-source-selection.ts"],
        priorHost: false,
        nativeTests: NATIVE_TESTS_FIXTURE,
        hostClosure: HOST_CLOSURE_FIXTURE,
      },
      { run_suite: "true", run_host: "true", run_cross: "true" },
    ],
    [
      "missing baseHash fails closed even with priorHost",
      {
        baseHash: undefined,
        headHash: "aaa",
        changedPaths: [],
        priorHost: true,
        nativeTests: NATIVE_TESTS_FIXTURE,
        hostClosure: HOST_CLOSURE_FIXTURE,
      },
      { run_suite: "true", run_host: "true", run_cross: "true" },
    ],
    [
      "missing headHash fails closed",
      {
        baseHash: "aaa",
        headHash: "",
        changedPaths: [],
        priorHost: false,
        nativeTests: NATIVE_TESTS_FIXTURE,
        hostClosure: HOST_CLOSURE_FIXTURE,
      },
      { run_suite: "true", run_host: "true", run_cross: "true" },
    ],
    [
      "missing changedPaths fails closed",
      {
        baseHash: "aaa",
        headHash: "aaa",
        changedPaths: undefined,
        priorHost: false,
        nativeTests: NATIVE_TESTS_FIXTURE,
        hostClosure: HOST_CLOSURE_FIXTURE,
      },
      { run_suite: "true", run_host: "true", run_cross: "true" },
    ],
  ];
  for (const [label, input, expected] of cases) {
    const actual = decideNativeSelection(input);
    assert.deepEqual(
      { run_suite: actual.run_suite, run_host: actual.run_host, run_cross: actual.run_cross },
      expected,
      label,
    );
  }
});

void test("decideNativeSelection covers every CROSS_WORKFLOW_PATHS entry", () => {
  const expectedWorkflowPaths = [
    ".github/workflows/native-engine.yml",
    ".github/workflows/engine-release.yml",
    "scripts/worktree-setup.sh",
    "tools/validation_key.py",
    "tools/ci_diff_base.py",
    "engine/tooling/engine-source-hash.ts",
    "engine/tooling/native-source-selection.ts",
  ];
  assert.deepEqual([...CROSS_WORKFLOW_PATHS].sort(), [...expectedWorkflowPaths].sort());
  for (const path of expectedWorkflowPaths) {
    const actual = decideNativeSelection({
      baseHash: "same",
      headHash: "same",
      changedPaths: [path],
      priorHost: false,
      nativeTests: NATIVE_TESTS_FIXTURE,
      hostClosure: HOST_CLOSURE_FIXTURE,
    });
    assert.deepEqual(
      { run_suite: actual.run_suite, run_host: actual.run_host, run_cross: actual.run_cross },
      { run_suite: "true", run_host: "true", run_cross: "true" },
      path,
    );
  }
});

void test("decideNativeSelection covers every HOST_TEST_EXACT entry and HOST_TEST_PREFIXES prefix", () => {
  const expectedExact = [
    "tests/test_review_shadow.py",
    "tests/test_command_api.py",
    "tests/__init__.py",
    "tests/harness_fixture_evidence.py",
    "tests/hold_actions.py",
    "tests/test_behaviour.py",
    "tests/test_land_receipts.py",
    "tests/test_merge_update_226.py",
    "tests/test_output_contract.py",
    "tests/test_retro_stack.py",
    "tools/behaviour.py",
    "tools/performance.py",
    "tools/performance_workers.py",
    "tools/suite_weights.py",
    "tools/test_scratch.py",
    "engine/tooling/bridge_checks.py",
    "engine/bridge.py",
    "engine/src/cli.ts",
    "engine/src/cli-routes.ts",
    "engine/tooling/run-tests.ts",
    "engine/tooling/test-timing/process-weights.json",
    "skills/agent-orchestration/SKILL.md",
    "skills/agent-orchestration/catalog.yaml",
  ];
  assert.deepEqual([...HOST_TEST_EXACT].sort(), [...expectedExact].sort());
  const expectedPrefixSamples: readonly [string, string][] = [
    ["tests/test_engine_", "tests/test_engine_oracle.py"],
    ["tests/test_projection_", "tests/test_projection_vectors.py"],
    ["tests/test_index_", "tests/test_index_settings.py"],
    ["tests/_", "tests/_engine_sandbox.py"],
    ["tests/fixtures/", "tests/fixtures/sample.json"],
    ["engine/contracts/", "engine/contracts/events-v1.json"],
    ["engine/tooling/parity/", "engine/tooling/parity/must-native.ts"],
    ["engine/src/slice-router/host-shape/", "engine/src/slice-router/host-shape/must-answer.json"],
    ["engine/src/index-store/", "engine/src/index-store/entry.ts"],
    ["skills/agent-orchestration/assets/", "skills/agent-orchestration/assets/assets.example.yaml"],
    ["skills/agent-orchestration/scripts/", "skills/agent-orchestration/scripts/orch_core.py"],
  ];
  assert.deepEqual(
    [...HOST_TEST_PREFIXES].sort(),
    expectedPrefixSamples.map(([prefix]) => prefix).sort(),
  );
  const hostInputs = [
    ...expectedExact,
    ...expectedPrefixSamples.map(([, sample]) => sample),
    "engine/contracts/wire-v1.json",
    "engine/src/core/policy-native.process.test.ts",
    "engine/tooling/projection-queries.ts",
    "engine/tooling/daemon-fixture.ts",
  ];
  for (const path of hostInputs) {
    const actual = decideNativeSelection({
      baseHash: "same",
      headHash: "same",
      changedPaths: [path],
      priorHost: false,
      nativeTests: NATIVE_TESTS_FIXTURE,
      hostClosure: HOST_CLOSURE_FIXTURE,
    });
    assert.deepEqual(
      { run_suite: actual.run_suite, run_host: actual.run_host, run_cross: actual.run_cross },
      { run_suite: "false", run_host: "true", run_cross: "false" },
      path,
    );
    const reused = decideNativeSelection({
      baseHash: "same",
      headHash: "same",
      changedPaths: [path],
      priorHost: true,
      nativeTests: NATIVE_TESTS_FIXTURE,
      hostClosure: HOST_CLOSURE_FIXTURE,
    });
    assert.deepEqual(
      { run_suite: reused.run_suite, run_host: reused.run_host, run_cross: reused.run_cross },
      { run_suite: "false", run_host: "false", run_cross: "false" },
      `${path} with priorHost`,
    );
  }
  const requiredClosures = [
    "engine/tooling/projection-parity.ts",
    "engine/src/index-store/entry.ts",
    "engine/tooling/daemon-client-benchmark.ts",
    "engine/tooling/daemon-client-probe.ts",
    "engine/tooling/daemon-client-native.process.test.ts",
    "engine/tooling/native-rpc.process.test.ts",
    "engine/tooling/policy-native-probe.ts",
    "engine/tooling/parity/must-native.ts",
    "engine/tooling/parity/installed-dispatch.ts",
    "engine/tooling/parity/tick-runs-native-probe.ts",
    "engine/tooling/parity/git-watch-native-probe.ts",
    "engine/tooling/parity/manifest-native-probe.ts",
    "engine/tooling/parity/read-journal-native-probe.ts",
    "engine/tooling/parity/ledger-scan-native-probe.ts",
    "engine/tooling/parity/record-reason-native-probe.ts",
    "engine/tooling/parity/stdin-flow-native-probe.ts",
    "engine/src/daemon.ts",
    "engine/tooling/run-tests.ts",
  ];
  assert.deepEqual([...HOST_CLOSURE_ENTRIES].sort(), [...requiredClosures].sort());
});

void test("extractNativeTests parses the real run-tests.ts and fails closed on invalid definitions", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const runTestsSrc = readFileSync(resolve(repoRoot, "engine/tooling/run-tests.ts"), "utf8");
  const parsed = extractNativeTests(runTestsSrc);
  assert.ok(parsed.length >= 7, `expected at least 7 NATIVE_TESTS, got ${parsed.length}`);
  for (const file of parsed) {
    assert.ok(file.startsWith("engine/"), file);
    assert.ok(existsSync(resolve(repoRoot, file)), `missing ${file}`);
  }
  assert.deepEqual(extractNativeTests('const NATIVE_TESTS = new Set(["src/a.process.test.ts"]);'), [
    "engine/src/a.process.test.ts",
  ]);
  assert.deepEqual(
    extractNativeTests('export const NATIVE_TESTS = new Set(["src/b.process.test.ts"]);'),
    ["engine/src/b.process.test.ts"],
  );
  for (const bad of [
    "const OTHER = new Set(['a']);",
    "const NATIVE_TESTS = new Set([]);",
    "const NATIVE_TESTS = new Set([dynamicVar]);",
    "const NATIVE_TESTS = (",
  ]) {
    assert.throws(() => extractNativeTests(bad), bad);
  }
});

function createSyntheticRepo(t: TestContext): {
  root: string;
  baseSha: string;
  commit: (files: Record<string, string | null>) => string;
} {
  const root = mkdtempSync(join(tmpdir(), "native-source-select-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gitEnv = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const writeFiles = (files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
  };
  git("init", "-q");
  writeFiles({
    ".nvmrc": "26.15.0\n",
    ".github/workflows/native-engine.yml": "name: Native engine\n",
    ".github/workflows/engine-release.yml": "name: Engine release\n",
    "engine/package.json": '{"name":"engine"}\n',
    "engine/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "engine/pnpm-workspace.yaml": "engineStrict: true\n",
    "engine/tsconfig.json": "{}\n",
    "engine/src/native.ts": 'import { leaf } from "./leaf.ts";\nexport const x = leaf;\n',
    "engine/src/leaf.ts": "export const leaf = 1;\n",
    "engine/tooling/native-build.ts": "export const b = 1;\n",
    "engine/tooling/build-node-bundle.ts": "export const n = 1;\n",
    "engine/tooling/cross/package.json": "{}\n",
    "engine/tooling/projection-parity.ts":
      'import { q } from "./projection-queries.ts";\nexport const p = q;\n',
    "engine/tooling/projection-queries.ts":
      'import "./optional-head.ts";\nimport "./removable-base.ts";\nexport const q = 1;\n',
    "engine/tooling/removable-base.ts": "export const r = 1;\n",
    "engine/tooling/daemon-client-benchmark.ts": "export const d = 1;\n",
    "engine/tooling/daemon-client-probe.ts": "export const p = 1;\n",
    "engine/tooling/daemon-client-native.process.test.ts": "export const t = 1;\n",
    "engine/tooling/native-rpc.process.test.ts": "export const t = 1;\n",
    "engine/tooling/policy-native-probe.ts": "export const p = 1;\n",
    "engine/contracts/events-v1.json": "[]\n",
    "engine/contracts/wire-v1.json": "{}\n",
    "engine/tooling/reference-readers.ts": "export const readers = () => [];\n",
    "engine/tooling/run-tests.ts":
      'import { readers } from "./reference-readers.ts";\nconst NATIVE_TESTS = new Set(["src/core/policy-native.process.test.ts"]);\nvoid NATIVE_TESTS;\nvoid readers;\n',
    "engine/src/core/policy-native.process.test.ts":
      'import { h } from "./policy-test-helper.ts";\nexport const t = h;\n',
    "engine/src/core/policy-test-helper.ts": "export const h = 1;\n",
    "engine/README.md": "readme\n",
    "skills/agent-orchestration/SKILL.md": "skill\n",
  });
  git("add", "-A");
  git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  const commit = (files: Record<string, string | null>) => {
    git("checkout", "-q", baseSha);
    for (const [rel, content] of Object.entries(files)) {
      if (content === null) git("rm", "-q", rel);
      else writeFiles({ [rel]: content });
    }
    git("add", "-A");
    git("commit", "-qm", "candidate");
    return git("rev-parse", "HEAD");
  };
  return { root, baseSha, commit };
}

void test("selectNativeJobs and CLI handle equal, host-only, different, parse-error, and missing-base commits", (t) => {
  const { root, baseSha, commit } = createSyntheticRepo(t);
  const cli = resolve(import.meta.dirname, "native-source-selection.ts");

  const unrelated = commit({
    "engine/README.md": "updated\n",
    "skills/agent-orchestration/engine-changes/0123456789abcdef": "",
  });
  const skipBoth = selectNativeJobs(root, { baseRef: baseSha, headRef: unrelated });
  assert.deepEqual(
    { run_suite: skipBoth.run_suite, run_host: skipBoth.run_host, run_cross: skipBoth.run_cross },
    { run_suite: "false", run_host: "false", run_cross: "false" },
  );

  const hostOnly = commit({ "engine/tooling/projection-queries.ts": "export const q = 2;\n" });
  const runHost = selectNativeJobs(root, { baseRef: baseSha, headRef: hostOnly });
  assert.deepEqual(
    { run_suite: runHost.run_suite, run_host: runHost.run_host, run_cross: runHost.run_cross },
    { run_suite: "false", run_host: "true", run_cross: "false" },
  );

  const nativeTestOnly = commit({
    "engine/src/core/policy-native.process.test.ts": "export const t = 2;\n",
  });
  const runNativeTest = selectNativeJobs(root, { baseRef: baseSha, headRef: nativeTestOnly });
  assert.deepEqual(
    {
      run_suite: runNativeTest.run_suite,
      run_host: runNativeTest.run_host,
      run_cross: runNativeTest.run_cross,
    },
    { run_suite: "false", run_host: "true", run_cross: "false" },
  );

  for (const counterexample of [
    "engine/tooling/native-rpc.process.test.ts",
    "engine/tooling/daemon-client-native.process.test.ts",
    "engine/tooling/daemon-client-probe.ts",
    "engine/tooling/policy-native-probe.ts",
    "engine/tooling/daemon-client-benchmark.ts",
    "engine/tooling/reference-readers.ts",
    "engine/contracts/events-v1.json",
    "engine/src/core/policy-test-helper.ts",
  ]) {
    const edited = commit({ [counterexample]: "changed\n" });
    const res = selectNativeJobs(root, { baseRef: baseSha, headRef: edited });
    assert.deepEqual(
      { run_suite: res.run_suite, run_host: res.run_host, run_cross: res.run_cross },
      { run_suite: "false", run_host: "true", run_cross: "false" },
      counterexample,
    );
  }

  const headOnlyAdded = commit({ "engine/tooling/optional-head.ts": "export const o = 1;\n" });
  const headOnlyRes = selectNativeJobs(root, { baseRef: baseSha, headRef: headOnlyAdded });
  assert.deepEqual(
    {
      run_suite: headOnlyRes.run_suite,
      run_host: headOnlyRes.run_host,
      run_cross: headOnlyRes.run_cross,
    },
    { run_suite: "false", run_host: "true", run_cross: "false" },
    "head snapshot closure detects newly added imported file",
  );

  const baseOnlyRemoved = commit({ "engine/tooling/removable-base.ts": null });
  const baseOnlyRes = selectNativeJobs(root, { baseRef: baseSha, headRef: baseOnlyRemoved });
  assert.deepEqual(
    {
      run_suite: baseOnlyRes.run_suite,
      run_host: baseOnlyRes.run_host,
      run_cross: baseOnlyRes.run_cross,
    },
    { run_suite: "false", run_host: "true", run_cross: "false" },
    "base snapshot closure detects removed imported file",
  );

  const sourceChanged = commit({ "engine/src/leaf.ts": "export const leaf = 2;\n" });
  const runAll = selectNativeJobs(root, { baseRef: baseSha, headRef: sourceChanged });
  assert.deepEqual(
    { run_suite: runAll.run_suite, run_host: runAll.run_host, run_cross: runAll.run_cross },
    { run_suite: "true", run_host: "true", run_cross: "true" },
  );

  const syntaxErr = commit({ "engine/src/leaf.ts": "export const leaf = (;\n" });
  const failedClosed = selectNativeJobs(root, { baseRef: baseSha, headRef: syntaxErr });
  assert.deepEqual(
    {
      run_suite: failedClosed.run_suite,
      run_host: failedClosed.run_host,
      run_cross: failedClosed.run_cross,
    },
    { run_suite: "true", run_host: "true", run_cross: "true" },
  );

  for (const badBase of ["", "0".repeat(40), "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"]) {
    const res = selectNativeJobs(root, { baseRef: badBase, headRef: unrelated });
    assert.deepEqual(
      { run_suite: res.run_suite, run_host: res.run_host, run_cross: res.run_cross },
      { run_suite: "true", run_host: "true", run_cross: "true" },
      `bad base ${badBase}`,
    );
  }

  const output = join(root, "github-output.txt");
  const proc = spawnSync(
    process.execPath,
    [cli, "--root", root, "--base", baseSha, "--head", unrelated],
    {
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: output },
    },
  );
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(readFileSync(output, "utf8"), "run_suite=false\nrun_host=false\nrun_cross=false\n");
});

void test("the native compiler cache key covers every compilation input", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const read = (p: string) => readFileSync(resolve(repoRoot, p), "utf8");
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter((p) => p !== "");
  const snapshot: RepoSnapshot = { files: new Map(tracked.map((p) => [p, () => read(p)])) };
  const workflow = read(".github/workflows/native-engine.yml");
  const step = workflow.split("id: compiler-cache\n")[1]?.split("\n      - ")[0] ?? "";
  const key = /^ +key: (native-compiler-.+)$/mu.exec(step)?.[1] ?? "";
  const globs = [...key.matchAll(/hashFiles\(([^)]*)\)/gu)].flatMap((call) =>
    [...(call[1] ?? "").matchAll(/'([^']+)'/gu)].map((quoted) => quoted[1] ?? ""),
  );

  const inputs = new Set(computeSourceHash(snapshot).files);
  for (const input of SOURCE_HASH_INPUTS) {
    if (input.kind === "workflow-pins" && snapshot.files.has(input.path)) inputs.add(input.path);
  }
  for (const file of ENGINE_INPUT_FILES) inputs.add(`engine/${file}`);
  for (const file of tracked) {
    if (/^engine\/(?:src|tooling\/guard)\//u.test(file)) inputs.add(file);
  }
  const extra = /const extraEntries = \[([\s\S]*?)\];/u.exec(
    read("engine/tooling/native-build.ts"),
  );
  const entries = [...(extra?.[1] ?? "").matchAll(/"([^"]+)"/gu)].map((quoted) => quoted[1] ?? "");
  assert.ok(entries.length > 0, "expected extraEntries in native-build.ts");
  for (const entry of [...entries, "tooling/daemon-client-probe.ts"]) {
    assert.ok(snapshot.files.has(`engine/${entry}`), entry);
    walkClosure(`engine/${entry}`, snapshot, inputs);
  }

  const covered = (file: string) =>
    globs.some((glob) => matchesGlob(file.replaceAll("/.", "/_"), glob));
  assert.ok(inputs.has("engine/src/native.ts"));
  assert.deepEqual(
    [...inputs].filter((file) => !covered(file)),
    [],
    "add these inputs to the native-compiler-* hashFiles() in native-engine.yml",
  );
  for (const literal of ["${{ runner.arch }}", "${{ env.NATIVE_TARGET }}", "ziglang-0.16.0"])
    assert.ok(key.includes(literal), literal);
  assert.ok(key.startsWith("native-compiler-ubuntu-22.04-"));
  const fallback = /restore-keys: \|\n +(\S.*)$/mu.exec(step)?.[1];
  assert.equal(fallback, key.slice(0, key.lastIndexOf("${{ hashFiles(")));
});
