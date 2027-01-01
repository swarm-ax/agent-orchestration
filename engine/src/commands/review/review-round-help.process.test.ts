import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { testCliEntry } from "../../../tooling/test-cli-entry.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const python = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const help = readFileSync(new URL("./review-round-help.fixture.txt", import.meta.url));
const clock = "2026-12-31T13:30:00+00:00";
const replayTail = ["--now", clock];
const plain = ["--help"];
const cap = ["--cap", "--help"];
// #3490 counted distinct argv/cwd pairs. These are the six deferrals in sample order.
const replays = [cap, plain, cap, plain, plain, plain];

function run(file: string, argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const { error, status, stdout, stderr } = spawnSync(file, argv, {
    cwd,
    env,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(error);
  return { status, stdout, stderr };
}

function sandbox() {
  const cwd = mkdtempSync(join(tmpdir(), "review-round-help-"));
  const env = {
    HOME: cwd,
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    XDG_CACHE_HOME: join(cwd, "cache"),
    TMPDIR: cwd,
    AO_NO_DAEMON: "1",
    AO_ENGINE: "ts",
    AO_ENGINE_RECORD: "0",
  };
  return { cwd, env };
}

function assertHelp(argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const args = ["review-round", ...argv];
  const expected = { status: 0, stdout: help, stderr: Buffer.alloc(0) };

  // Fail visibly if the CLI tries to use its Python bridge.
  const engineEnv = { ...env, PATH: "" };
  assert.deepEqual(run(process.execPath, [testCliEntry(), ...args], cwd, engineEnv), expected);
  const native = process.env.AO_TEST_NATIVE_BIN;
  if (native !== undefined) assert.deepEqual(run(native, args, cwd, engineEnv), expected);
  assert.deepEqual(runReviewRoundCommand(argv, { cwd, env }), {
    status: "handled",
    exitCode: expected.status,
    stdout: expected.stdout.toString(),
    stderr: "",
  });
  assert.deepEqual(readdirSync(cwd), [], "engine help writes no files");
}

void test("Python review-round help differs only in the legacy value-taking alias", (t) => {
  const { cwd, env } = sandbox();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const interpreter = process.env.AO_TEST_HELP_PYTHON ?? "python3";
  const canonical = help.toString();
  const compactAlias = "  --repo, --repo-name NAME       canonical repo name\n";
  const legacyAlias = "  --repo NAME, --repo-name NAME  canonical repo name\n";
  assert.ok(canonical.includes(compactAlias));
  for (const args of [
    plain,
    ["-h"],
    cap,
    ...[plain, cap].map((argv) => [...argv, ...replayTail]),
  ]) {
    const result = run(interpreter, ["-IB", python, "review-round", ...args], cwd, {
      ...env,
      _AO_HANDED_OFF: "1",
    });
    assert.deepEqual(
      { ...result, stdout: result.stdout.toString().replace(legacyAlias, compactAlias) },
      { status: 0, stdout: canonical, stderr: Buffer.alloc(0) },
    );
  }
  assert.deepEqual(readdirSync(cwd), [], "Python help writes no files");
});

for (const [index, args] of replays.entries()) {
  void test(`CRA help replay ${index + 1}: ${args.join(" ")}`, (t) => {
    const { cwd, env } = sandbox();
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    assertHelp([...args, ...replayTail], cwd, env);
  });
}

void test("review-round help keeps plain help and answers the original cap-help argv", (t) => {
  const { cwd, env } = sandbox();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const args of [plain, ["-h"], cap]) assertHelp(args, cwd, env);
});

void test("review-round help keeps the earlier errors and other deferrals", (t) => {
  const { cwd, env } = sandbox();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const argv of [
    ["--cap=1", ...plain],
    ["--ref", ...plain],
  ]) {
    const expected = run("python3", ["-I", python, "review-round", ...argv], cwd, {
      ...env,
      _AO_HANDED_OFF: "1",
    });
    assert.equal(expected.status, 2);
    assert.deepEqual(runReviewRoundCommand(argv, { cwd, env }), {
      status: "handled",
      exitCode: expected.status,
      stdout: expected.stdout.toString(),
      stderr: expected.stderr.toString(),
    });
  }
  for (const argv of [
    [...plain, "--now"],
    [...plain, "--now=2026-12-31T13:30:00+00:00"],
    [...plain, "--now", "bad"],
    [...plain, "--now", "２０２６-12-31T13:30:00+00:00"],
    [...plain, "--now", `${clock}\n`],
    ["-h", ...replayTail],
    ["--ref=https://[", ...plain, ...replayTail],
    [...plain, ...replayTail, "--ref=https://["],
  ]) {
    assert.equal(runReviewRoundCommand(argv, { cwd, env }).status, "defer", argv.join(" "));
  }
  for (const override of [{ FORCE_COLOR: "1" }, { PYTHONIOENCODING: "ascii" }, { LANG: "C" }]) {
    const result = runReviewRoundCommand([...cap, ...replayTail], {
      cwd,
      env: { ...env, ...override },
    });
    assert.equal(result.status, "defer", JSON.stringify(override));
  }
  assert.deepEqual(readdirSync(cwd), []);
});
