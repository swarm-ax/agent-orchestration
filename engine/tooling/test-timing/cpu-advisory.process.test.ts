import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { scratchRoot } from "../scratch-root.ts";
import {
  createCpuAdvisoryReporter,
  evaluateCpuAdvisory,
  resolveChangedEngineFiles,
} from "./cpu-advisory.ts";

const engineRoot = join(import.meta.dirname, "../..");
const runnerModuleUrl = pathToFileURL(join(import.meta.dirname, "../run-test-files.ts")).href;
const advisoryModuleUrl = pathToFileURL(join(import.meta.dirname, "./cpu-advisory.ts")).href;

function initTempGitRepo(root: string): {
  baseSha: string;
  commitFile: (rel: string, content?: string) => void;
} {
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) {
    Reflect.deleteProperty(gitEnv, key);
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8" }).trim();
  git("init", "-q");
  const commitFile = (rel: string, content = `// ${rel}\n`) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
    git("add", rel);
    git("commit", "-q", "-m", `add ${rel}`);
  };
  commitFile(
    "engine/src/legacy-slow.process.test.ts",
    'import { test } from "node:test"; test("legacy", () => { const end = performance.now() + 25; let x = 0; while (performance.now() < end) x += Math.sqrt(x + 1); if (x < 0) console.log(x); });\n',
  );
  const baseSha = git("rev-parse", "HEAD");
  return { baseSha, commitFile };
}

void test("resolveChangedEngineFiles detects only ACMR engine files on pull_request and stays silent otherwise", (t) => {
  const repo = mkdtempSync(join(scratchRoot(), "ao-cpu-adv-git-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { baseSha, commitFile } = initTempGitRepo(repo);
  commitFile("engine/src/new-slow.process.test.ts");
  commitFile("README.md");

  const engineCwd = join(repo, "engine");
  const changed = resolveChangedEngineFiles(
    {
      AO_PROCESS_EVENT: "pull_request",
      AO_PROCESS_BASE: baseSha,
      // Poison parent git env vars to confirm they are stripped.
      GIT_DIR: "/nonexistent/git-dir",
      GIT_WORK_TREE: "/nonexistent/work-tree",
    },
    engineCwd,
  );
  assert.deepEqual(changed, new Set(["src/new-slow.process.test.ts"]));

  assert.equal(
    resolveChangedEngineFiles(
      { GITHUB_EVENT_NAME: "merge_group", CANDIDATE_BASE: baseSha },
      engineCwd,
    ),
    null,
  );
  assert.equal(
    resolveChangedEngineFiles({ GITHUB_EVENT_NAME: "push", CANDIDATE_BASE: baseSha }, engineCwd),
    null,
  );
  assert.equal(
    resolveChangedEngineFiles({ AO_PROCESS_EVENT: "pull_request", AO_PROCESS_BASE: "" }, engineCwd),
    null,
  );
  assert.equal(
    resolveChangedEngineFiles(
      {
        AO_PROCESS_EVENT: "pull_request",
        AO_PROCESS_BASE: "0000000000000000000000000000000000000000",
      },
      engineCwd,
    ),
    null,
  );
  assert.equal(
    resolveChangedEngineFiles(
      { AO_PROCESS_EVENT: "pull_request", AO_PROCESS_BASE: "--option" },
      engineCwd,
    ),
    null,
  );

  // Fallback to GITHUB_EVENT_NAME + CANDIDATE_BASE works too.
  const viaFallback = resolveChangedEngineFiles(
    { GITHUB_EVENT_NAME: "pull_request", CANDIDATE_BASE: baseSha },
    engineCwd,
  );
  assert.deepEqual(viaFallback, new Set(["src/new-slow.process.test.ts"]));

  // Reporter with injected warnings never throws and emits expected lines.
  const lines: string[] = [];
  const report = createCpuAdvisoryReporter(
    { AO_PROCESS_EVENT: "pull_request", AO_PROCESS_BASE: baseSha, GITHUB_ACTIONS: "true" },
    engineCwd,
    { unitMs: 100, processMs: 500 },
    (line) => lines.push(line),
  );
  report("process", "src/legacy-slow.process.test.ts", 900);
  assert.equal(lines.length, 0);
  report("process", "src/new-slow.process.test.ts", 900);
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? "", /^advisory: slow test engine\/src\/new-slow\.process\.test\.ts /u);
  assert.match(lines[1] ?? "", /^::warning file=engine\/src\/new-slow\.process\.test\.ts::/u);
});

void test(
  "TestFiles emits non-blocking CPU advisory only for changed slow files while keeping exit 0 and test-file-timing unchanged",
  { skip: process.platform !== "linux" },
  (t) => {
    const repo = mkdtempSync(join(scratchRoot(), "ao-cpu-adv-runner-"));
    const scratch = join(repo, "scratch");
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const { baseSha, commitFile } = initTempGitRepo(repo);
    writeFileSync(join(repo, "package.json"), '{"type":"module"}', "utf8");
    const engineCwd = join(repo, "engine");
    writeFileSync(join(engineCwd, "package.json"), '{"type":"module"}', "utf8");
    commitFile(
      "engine/src/new-slow.process.test.ts",
      'import { test } from "node:test"; test("slow", () => { const end = performance.now() + 25; let x = 0; while (performance.now() < end) x += Math.sqrt(x + 1); if (x < 0) console.log(x); });\n',
    );
    const probePath = join(repo, "probe.ts");
    writeFileSync(
      probePath,
      `
import { TestFiles } from ${JSON.stringify(runnerModuleUrl)};
import { createCpuAdvisoryReporter } from ${JSON.stringify(advisoryModuleUrl)};
const env = { ...process.env };
const advisory = createCpuAdvisoryReporter(env, process.cwd(), { unitMs: 1, processMs: 1 });
const runner = new TestFiles(env, ${JSON.stringify(scratch)}, () => 10_000, advisory);
await runner.run(
  ["src/legacy-slow.process.test.ts", "src/new-slow.process.test.ts"],
  1,
  false,
  false,
  false,
  true,
  undefined,
  "process",
);
`,
      "utf8",
    );

    const probeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      AO_PROCESS_EVENT: "pull_request",
      AO_PROCESS_BASE: baseSha,
      GITHUB_ACTIONS: "true",
    };
    Reflect.deleteProperty(probeEnv, "NODE_TEST_CONTEXT");
    const probe = spawnSync(process.execPath, [probePath], {
      cwd: engineCwd,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: probeEnv,
    });
    assert.ifError(probe.error);
    assert.equal(probe.status, 0, probe.stderr + probe.stdout);
    assert.match(
      probe.stdout,
      /^test-file-timing group=process file=src\/legacy-slow\.process\.test\.ts wall=\d+ms cpu=\d+ms$/mu,
    );
    assert.match(
      probe.stdout,
      /^test-file-timing group=process file=src\/new-slow\.process\.test\.ts wall=\d+ms cpu=\d+ms$/mu,
    );
    assert.doesNotMatch(probe.stderr, /legacy-slow\.process\.test\.ts/u);
    assert.match(
      probe.stderr,
      /^advisory: slow test engine\/src\/new-slow\.process\.test\.ts used .+ CPU \(cap 0\.0s\);/mu,
    );
    assert.match(
      probe.stderr,
      /^::warning file=engine\/src\/new-slow\.process\.test\.ts::slow test engine\/src\/new-slow\.process\.test\.ts used /mu,
    );
  },
);

void test("advisory solo re-measure command emits test-file-timing with measured CPU", () => {
  const rel = "tooling/test-timing/cpu-advisory.test.ts";
  const advisory = evaluateCpuAdvisory({
    group: "unit",
    file: rel,
    cpuMs: 12_500,
    changedFiles: new Set([rel]),
  });
  assert.ok(advisory !== null);
  const cmdMatch = /re-measure solo with `([^`]+)`/u.exec(advisory.message);
  assert.ok(cmdMatch?.[1] !== undefined, `missing re-measure command in: ${advisory.message}`);
  const prefix = "pnpm -C engine exec node ";
  assert.ok(cmdMatch[1].startsWith(prefix), `unexpected command format: ${cmdMatch[1]}`);
  const nodeArgs = cmdMatch[1].slice(prefix.length).split(/\s+/u);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AO_VERIFY_SLOT: "0",
    AO_ENGINE_TEST_CONCURRENCY: "1",
  };
  Reflect.deleteProperty(env, "NODE_TEST_CONTEXT");
  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: engineRoot,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env,
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const cpuPattern = process.platform === "linux" ? "\\d+ms" : "(?:\\d+ms|na)";
  assert.match(
    res.stdout,
    new RegExp(
      `^test-file-timing group=\\S+ file=${rel.replaceAll(".", "\\.")} wall=\\d+ms cpu=${cpuPattern}$`,
      "mu",
    ),
    `recommended command \`${cmdMatch[1]}\` did not emit test-file-timing:\n${res.stdout}`,
  );
});
