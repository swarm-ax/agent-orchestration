import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { DEFAULT_PROCESS_WEIGHT, processShard, processWeights } from "./run-tests.ts";
import { scratchRoot } from "./scratch-root.ts";
import {
  MAX_PROCESS_SHARDS,
  MAX_SHARD_WEIGHT_BUDGET,
  selectProcessTests,
} from "./select-process-tests.ts";

const FULL_SHARDS = Array.from(
  { length: MAX_PROCESS_SHARDS },
  (_, index) => `${index + 1}/${MAX_PROCESS_SHARDS}`,
);

function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

void test("gitChangedPaths pins --no-renames so a cross-area git mv selects the old area subtree", () => {
  const root = mkdtempSync(join(scratchRoot(), "ao-select-rename-"));
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "diff.renames", "true");
    writeRepoFile(
      root,
      "engine/src/alpha/moved.ts",
      "export function computeMovedValue(n: number): number {\n  return n * 2 + 1;\n}\n",
    );
    writeRepoFile(root, "engine/src/alpha/alpha.process.test.ts", "export const alpha = true;\n");
    writeRepoFile(root, "engine/src/beta/beta.process.test.ts", "export const beta = true;\n");
    writeRepoFile(root, "engine/src/gamma/gamma.process.test.ts", "export const gamma = true;\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");

    git("mv", "engine/src/alpha/moved.ts", "engine/src/beta/moved.ts");
    git("commit", "-qm", "cross-area move");

    const result = selectProcessTests({
      event: "pull_request",
      base,
      repoRoot: root,
      weights: new Map(),
    });
    assert.equal(result.full, false);
    assert.deepEqual(result.files, [
      "src/alpha/alpha.process.test.ts",
      "src/beta/beta.process.test.ts",
    ]);
    assert.deepEqual(result.shards, ["1/1"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function setupTempSelectorRepo(
  t: { after: (fn: () => void) => void },
  prefix: string,
  sourceEngineRoot: string = resolve(import.meta.dirname, ".."),
): {
  root: string;
  git: (...args: string[]) => string;
} {
  const root = mkdtempSync(join(scratchRoot(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const engineRoot = resolve(import.meta.dirname, "..");
  cpSync(join(sourceEngineRoot, "tooling"), join(root, "engine/tooling"), { recursive: true });
  rmSync(join(root, "engine/tooling/test-timing/weights.d"), { recursive: true, force: true });
  mkdirSync(join(root, "engine/tooling/test-timing/weights.d"), { recursive: true });
  writeFileSync(join(root, "engine/tooling/test-timing/process-weights.json"), "{}\n", "utf8");
  mkdirSync(join(root, "engine/src"), { recursive: true });
  symlinkSync(
    join(engineRoot, "src/lifecycle-supervisor.ts"),
    join(root, "engine/src/lifecycle-supervisor.ts"),
  );
  writeFileSync(join(root, "engine/package.json"), '{"type":"module"}\n');
  symlinkSync(join(engineRoot, "node_modules"), join(root, "engine/node_modules"));
  for (const name of ["a", "b", "c", "d"]) {
    writeRepoFile(root, `engine/src/area/${name}.process.test.ts`, "export const ok = true;\n");
  }
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8" }).trim();
  git("init", "-q");
  return { root, git };
}

void test("select-process-tests CLI exits 0 with full=true and 8 shards when weights.d has a malformed fragment", (t) => {
  const { root, git } = setupTempSelectorRepo(t, "ao-select-bad-fragment-");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeRepoFile(root, "engine/tooling/test-timing/weights.d/bad.json", "{not valid json");
  git("add", "-A");
  git("commit", "-qm", "bad fragment");

  const proc = spawnSync(
    process.execPath,
    [
      join(root, "engine/tooling/select-process-tests.ts"),
      "--event",
      "pull_request",
      "--base",
      base,
      "--json",
    ],
    { cwd: join(root, "engine"), encoding: "utf8" },
  );
  assert.equal(proc.status, 0, proc.stderr + proc.stdout);
  const lines = proc.stdout.trim().split("\n");
  const parsed = JSON.parse(lines.at(-1) ?? "{}") as {
    full: boolean;
    shards: string[];
    shardCount: number;
  };
  assert.equal(parsed.full, true);
  assert.equal(parsed.shardCount, MAX_PROCESS_SHARDS);
  assert.deepEqual(parsed.shards, FULL_SHARDS);
});

void test("select-process-tests CLI fails closed when a PR deletes a test referenced by an untouched weights.d fragment", (t) => {
  const { root, git } = setupTempSelectorRepo(t, "ao-select-stale-fragment-");
  writeRepoFile(root, "engine/src/area/e.process.test.ts", "export const ok = true;\n");
  writeRepoFile(
    root,
    "engine/tooling/test-timing/weights.d/e.json",
    JSON.stringify({ "src/area/e.process.test.ts": 90 }),
  );
  git("add", "-A");
  git("commit", "-qm", "base with e and fragment");
  const base = git("rev-parse", "HEAD");
  git("rm", "-q", "engine/src/area/e.process.test.ts");
  git("commit", "-qm", "delete e leaving fragment untouched");

  const proc = spawnSync(
    process.execPath,
    [
      join(root, "engine/tooling/select-process-tests.ts"),
      "--event",
      "pull_request",
      "--base",
      base,
      "--json",
    ],
    { cwd: join(root, "engine"), encoding: "utf8" },
  );
  assert.equal(proc.status, 0, proc.stderr + proc.stdout);
  const lines = proc.stdout.trim().split("\n");
  const parsed = JSON.parse(lines.at(-1) ?? "{}") as {
    full: boolean;
    reason: string;
    shards: string[];
    shardCount: number;
  };
  assert.equal(parsed.full, true);
  assert.equal(parsed.shardCount, MAX_PROCESS_SHARDS);
  assert.deepEqual(parsed.shards, FULL_SHARDS);
  assert.match(parsed.reason, /weights\.d\/e\.json/u);
  assert.match(parsed.reason, /src\/area\/e\.process\.test\.ts/u);
});

void test("setupTempSelectorRepo isolates temp repo from source engine weight files", (t) => {
  const sourceEngineRoot = mkdtempSync(join(scratchRoot(), "ao-select-source-engine-"));
  t.after(() => rmSync(sourceEngineRoot, { recursive: true, force: true }));
  const realEngineRoot = resolve(import.meta.dirname, "..");
  cpSync(join(realEngineRoot, "tooling"), join(sourceEngineRoot, "tooling"), { recursive: true });
  writeRepoFile(
    sourceEngineRoot,
    "tooling/test-timing/weights.d/a-real-src.json",
    JSON.stringify({ "src/other/real.process.test.ts": 12 }),
  );
  writeRepoFile(
    sourceEngineRoot,
    "tooling/test-timing/process-weights.json",
    JSON.stringify({ "src/other/real.process.test.ts": 12 }),
  );

  const { root, git } = setupTempSelectorRepo(t, "ao-select-isolated-", sourceEngineRoot);
  assert.deepEqual(readdirSync(join(root, "engine/tooling/test-timing/weights.d")), []);
  assert.equal(
    readFileSync(join(root, "engine/tooling/test-timing/process-weights.json"), "utf8"),
    "{}\n",
  );

  writeRepoFile(root, "engine/src/area/e.process.test.ts", "export const ok = true;\n");
  writeRepoFile(
    root,
    "engine/tooling/test-timing/weights.d/e.json",
    JSON.stringify({ "src/area/e.process.test.ts": 90 }),
  );
  git("add", "-A");
  git("commit", "-qm", "base with e and fragment");
  const base = git("rev-parse", "HEAD");
  git("rm", "-q", "engine/src/area/e.process.test.ts");
  git("commit", "-qm", "delete e leaving fragment untouched");

  const proc = spawnSync(
    process.execPath,
    [
      join(root, "engine/tooling/select-process-tests.ts"),
      "--event",
      "pull_request",
      "--base",
      base,
      "--json",
    ],
    { cwd: join(root, "engine"), encoding: "utf8" },
  );
  assert.equal(proc.status, 0, proc.stderr + proc.stdout);
  const lines = proc.stdout.trim().split("\n");
  const parsed = JSON.parse(lines.at(-1) ?? "{}") as {
    full: boolean;
    reason: string;
    shards: string[];
    shardCount: number;
  };
  assert.equal(parsed.full, true);
  assert.equal(parsed.shardCount, MAX_PROCESS_SHARDS);
  assert.deepEqual(parsed.shards, FULL_SHARDS);
  assert.match(parsed.reason, /weights\.d\/e\.json/u);
  assert.doesNotMatch(parsed.reason, /a-real-src\.json/u);
});

void test("select-process-tests CLI selects the selector process test when a PR deletes a weights.d fragment", (t) => {
  const { root, git } = setupTempSelectorRepo(t, "ao-select-deleted-fragment-");
  const fragment = "engine/tooling/test-timing/weights.d/a.json";
  writeRepoFile(root, fragment, JSON.stringify({ "src/area/a.process.test.ts": 90 }));
  git("add", "-A");
  git("commit", "-qm", "base with fragment");
  const base = git("rev-parse", "HEAD");
  git("rm", "-q", fragment);
  git("commit", "-qm", "delete fragment");

  const proc = spawnSync(
    process.execPath,
    [
      join(root, "engine/tooling/select-process-tests.ts"),
      "--event",
      "pull_request",
      "--base",
      base,
      "--json",
    ],
    { cwd: join(root, "engine"), encoding: "utf8" },
  );
  assert.equal(proc.status, 0, proc.stderr + proc.stdout);
  const lines = proc.stdout.trim().split("\n");
  const parsed = JSON.parse(lines.at(-1) ?? "{}") as { full: boolean; files: string[] };
  assert.equal(parsed.full, false);
  assert.deepEqual(parsed.files, ["tooling/select-process-tests.process.test.ts"]);
});

void test("process selection excludes MCP load and perf files even when changed or imported", () => {
  const exclusive = ["src/foo/bar.perf.test.ts", "src/mcp/load.process.test.ts"];
  const source = "src/shared.ts";
  const process = "src/foo/consumer.process.test.ts";
  const allFiles = [
    ...exclusive,
    source,
    process,
    "src/foo/consumer.test.ts",
    "src/unrelated/other.process.test.ts",
  ];
  for (const event of ["pull_request", "merge_group"]) {
    const result = selectProcessTests({
      event,
      allFiles,
      changedPaths: [...exclusive, source].map((file) => `engine/${file}`),
      readSource: (file) =>
        [...exclusive, process].includes(file) ? 'import { value } from "../shared.ts";' : "",
    });
    assert.deepEqual(
      result.files,
      event === "pull_request" ? [process] : [process, "src/unrelated/other.process.test.ts"],
    );
  }
});

void test("real full-suite process shards remain valid as weights grow", () => {
  const proc = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "select-process-tests.ts"), "--event", "merge_group", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(proc.status, 0, proc.stderr + proc.stdout);
  const plan = JSON.parse(proc.stdout) as { files: string[]; shards: string[] };
  const assigned = plan.shards.map((shard) => processShard([...plan.files], shard));
  assert.ok(assigned.length > 0);
  assert.deepEqual(assigned.flat().sort(), [...plan.files].sort());
  const maxShardWeight = Math.max(
    ...assigned.map((files) =>
      files.reduce((sum, file) => sum + (processWeights.get(file) ?? DEFAULT_PROCESS_WEIGHT), 0),
    ),
  );
  assert.ok(maxShardWeight > 0);
});

void test("CLI emits a budget advisory without failing", (t) => {
  const { root } = setupTempSelectorRepo(t, "ao-select-over-budget-");
  const heavyEntries = Array.from({ length: MAX_PROCESS_SHARDS }, (_, index) => [
    `src/area/heavy-${index}.process.test.ts`,
    MAX_SHARD_WEIGHT_BUDGET + 100,
  ]);
  for (const [rel] of heavyEntries) writeRepoFile(root, `engine/${rel}`, "export {};\n");
  writeRepoFile(
    root,
    "engine/tooling/test-timing/weights.d/heavy.json",
    JSON.stringify(Object.fromEntries(heavyEntries)),
  );
  const proc = spawnSync(
    process.execPath,
    [join(root, "engine/tooling/select-process-tests.ts"), "--event", "merge_group", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(proc.status, 0, proc.stderr + proc.stdout);
  const plan = JSON.parse(proc.stdout) as { shards: string[]; budgetAdvisory: string };
  assert.equal(plan.shards.length, MAX_PROCESS_SHARDS);
  assert.equal(proc.stderr.trim(), `advisory: ${plan.budgetAdvisory}`);
  assert.match(
    plan.budgetAdvisory,
    new RegExp(
      `MAX_SHARD_WEIGHT_BUDGET=${MAX_SHARD_WEIGHT_BUDGET}s.*shards=${MAX_PROCESS_SHARDS}\\b`,
      "u",
    ),
  );
});

void test("queue CLI warns at eight shards and when the pool budget is below the timeout floor", (t) => {
  const { root } = setupTempSelectorRepo(t, "ao-select-queue-");
  const files = Array.from({ length: 20 }, (_, i) => `src/area/queue-${i}.process.test.ts`);
  for (const rel of files) writeRepoFile(root, `engine/${rel}`, "export {};\n");
  for (const [weight, cap, expected] of [
    [575, 2, 4],
    [575, 7, 7],
    [575, 8, 8],
    [575, 9, 9],
    [2000, 6, 6],
  ] as const) {
    writeRepoFile(
      root,
      "engine/tooling/test-timing/weights.d/queue.json",
      JSON.stringify(Object.fromEntries(files.map((file) => [file, weight]))),
    );
    const proc = spawnSync(
      process.execPath,
      [
        join(root, "engine/tooling/select-process-tests.ts"),
        "--queue",
        "--max-shards",
        String(cap),
        "--json",
      ],
      { encoding: "utf8" },
    );
    assert.equal(proc.status, 0, proc.stderr);
    const result = JSON.parse(proc.stdout) as { shardCount: number };
    assert.equal(result.shardCount, expected);
    assert.equal(proc.stderr.includes("::warning::Queue capacity"), expected >= 8);
    assert.equal(proc.stderr.includes("::warning::Queue suite weight"), weight === 2000);
  }
});

void test("queue uses all twelve shards when weights cannot establish a safe floor", (t) => {
  const { root } = setupTempSelectorRepo(t, "ao-select-queue-invalid-");
  writeRepoFile(root, "engine/tooling/test-timing/weights.d/broken.json", "{");
  const proc = spawnSync(
    process.execPath,
    [join(root, "engine/tooling/select-process-tests.ts"), "--queue", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal((JSON.parse(proc.stdout) as { shardCount: number }).shardCount, 12);
  assert.match(proc.stderr, /process weights failed/u);
});

void test("queue events read the runner pool only when the workflow configures it", (t) => {
  const { root } = setupTempSelectorRepo(t, "ao-select-queue-pool-");
  const output = join(root, "github-output");
  const run = (event: string) => {
    writeFileSync(output, "");
    const proc = spawnSync(
      process.execPath,
      [
        join(root, "engine/tooling/select-process-tests.ts"),
        "--event",
        event,
        "--github-output",
        output,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          RUNNER_POOL_CONFIG: ".github/runner-pool.json",
          GH_TOKEN: "",
        },
      },
    );
    assert.equal(proc.status, 0, proc.stderr);
    return { stderr: proc.stderr, output: readFileSync(output, "utf8") };
  };
  const queue = run("merge_group");
  assert.match(queue.stderr, /::notice::Runner pool unavailable/u);
  assert.equal(queue.output, 'shards=["1/4","2/4","3/4","4/4"]\nshard_count=4\nfull=true\n');
  assert.doesNotMatch(run("pull_request").stderr, /Runner pool/u);
});
