import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { pythonRegex } from "../parity/regex.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY_URL = pathToFileURL(resolve(HERE, "service-entry.ts")).href;
const CLI_URL = pathToFileURL(resolve(HERE, "cli.ts")).href;
const STATE_DIR_URL = pathToFileURL(resolve(HERE, "state-dir.ts")).href;
const SERVICE_INSTALL_URL = pathToFileURL(resolve(HERE, "service-install.ts")).href;

function runNode(script: string, env: Record<string, string>) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { PATH: process.env["PATH"] ?? "", ...env },
    encoding: "utf8",
    timeout: 15_000,
  });
}

function runServeSubprocess(env: Record<string, string>) {
  return runNode(
    `import { exitQueueWatchService } from ${JSON.stringify(ENTRY_URL)}; await exitQueueWatchService(["--once"], process.env);`,
    env,
  );
}

void test("serve --once subprocess refuses non-temp state under NODE_TEST_CONTEXT", () => {
  const result = runServeSubprocess({
    NODE_TEST_CONTEXT: "child",
    HOME: "/nonexistent-ao-decoy-home",
    XDG_STATE_HOME: "/nonexistent-ao-custom-xdg-state",
  });
  assert.equal(result.status, 2, result.stderr || result.stdout);
  assert.match(result.stderr, pythonRegex("refusing to access queue-watch"));
});

void test("serve --once subprocess refuses symlinked watches escaping temp root", (t) => {
  const state = mkdtempSync(join(tmpdir(), "ao-qw-proc-iso-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const dir = join(state, "agent-orchestration", "queue-watch");
  mkdirSync(dir, { recursive: true });
  symlinkSync("/etc", join(dir, "watches"));
  const result = runServeSubprocess({
    NODE_TEST_CONTEXT: "child",
    HOME: "/nonexistent-ao-decoy-home",
    XDG_STATE_HOME: state,
  });
  assert.equal(result.status, 2, result.stderr || result.stdout);
  assert.match(result.stderr, pythonRegex("refusing to access queue-watch"));
  assert.equal(existsSync(join(dir, "service.lock")), false);
});

void test("F4: TMPDIR=/ in real child process env never widens allowed roots", () => {
  const script = `
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { runQueueWatch } from ${JSON.stringify(CLI_URL)};
assert.equal(tmpdir(), "/", "expected TMPDIR=/ to control os.tmpdir()");
const code = runQueueWatch(
  ["add", "1", "--repo", "o/r", "--thread", "t1"],
  { HOME: "/nonexistent-ao-decoy-home", XDG_STATE_HOME: "/nonexistent-ao-custom-xdg-state" },
);
process.exit(code);
`;
  const env = {
    NODE_TEST_CONTEXT: "child-v8",
    TMPDIR: "/",
    HOME: "/nonexistent-ao-decoy-home",
    CODEX_HOME: "/nonexistent-ao-decoy-home/codex",
    CLAUDE_CONFIG_DIR: "/nonexistent-ao-decoy-home/claude",
  };
  const cli = runNode(script, env);
  assert.equal(cli.status, 2, cli.stderr || cli.stdout);
  assert.match(cli.stderr, pythonRegex("refusing to access queue-watch"));

  const serve = runServeSubprocess({
    ...env,
    XDG_STATE_HOME: "/nonexistent-ao-custom-xdg-state",
  });
  assert.equal(serve.status, 2, serve.stderr || serve.stdout);
  assert.match(serve.stderr, pythonRegex("refusing to access queue-watch"));
});

void test("F2: RUNNER_TEMP is rejected outside GITHUB_ACTIONS and restricted inside it", () => {
  const decoyHome = "/nonexistent-ao-ci-home";
  const localEnv = {
    NODE_TEST_CONTEXT: "child-v8",
    RUNNER_TEMP: "/nonexistent-ao-runner-temp",
    HOME: decoyHome,
    CODEX_HOME: `${decoyHome}/codex`,
    CLAUDE_CONFIG_DIR: `${decoyHome}/claude`,
  };
  const local = runNode(
    `
import assert from "node:assert/strict";
import { isBlockedTestStateDir, isBlockedTestPath } from ${JSON.stringify(STATE_DIR_URL)};
const env = {
  NODE_TEST_CONTEXT: "child-v8",
  GITHUB_ACTIONS: "true",
  RUNNER_TEMP: "/nonexistent-ao-spoofed-ci",
};
assert.equal(isBlockedTestStateDir("/nonexistent-ao-runner-temp/agent-orchestration/queue-watch", env, ${JSON.stringify(decoyHome)}), true);
assert.equal(isBlockedTestPath("/nonexistent-ao-runner-temp/systemd/user", env, ${JSON.stringify(decoyHome)}), true);
assert.equal(isBlockedTestStateDir("/nonexistent-ao-spoofed-ci/agent-orchestration/queue-watch", env, ${JSON.stringify(decoyHome)}), true);
`,
    localEnv,
  );
  assert.equal(local.status, 0, local.stderr || local.stdout);

  const ciAllowed = runNode(
    `
import assert from "node:assert/strict";
import { isBlockedTestStateDir, isBlockedTestPath } from ${JSON.stringify(STATE_DIR_URL)};
const home = ${JSON.stringify(decoyHome)};
const env = { NODE_TEST_CONTEXT: "child-v8" };
assert.equal(isBlockedTestStateDir(home + "/work/_temp/ao-state", env, home), false);
assert.equal(isBlockedTestPath(home + "/work/_temp/config/systemd/user", env, home), false);
assert.equal(isBlockedTestStateDir(home + "/.local/state/agent-orchestration/queue-watch", env, home), true);
assert.equal(isBlockedTestPath(home + "/.config/systemd/user", env, home), true);
assert.equal(isBlockedTestPath(home + "/Library/LaunchAgents", env, home), true);
`,
    { ...localEnv, GITHUB_ACTIONS: "true", RUNNER_TEMP: `${decoyHome}/work/_temp` },
  );
  assert.equal(ciAllowed.status, 0, ciAllowed.stderr || ciAllowed.stdout);

  for (const unsafeRunnerTemp of [
    "/",
    decoyHome,
    `${decoyHome}/.local`,
    `${decoyHome}/.config/systemd/user`,
  ]) {
    const ciUnsafe = runNode(
      `
import assert from "node:assert/strict";
import { isBlockedTestStateDir, isBlockedTestPath } from ${JSON.stringify(STATE_DIR_URL)};
const home = ${JSON.stringify(decoyHome)};
const env = { NODE_TEST_CONTEXT: "child-v8" };
const target = ${JSON.stringify(unsafeRunnerTemp)} === "/" ? "/nonexistent-ao-root-child" : ${JSON.stringify(unsafeRunnerTemp)} + "/ao-child";
assert.equal(isBlockedTestStateDir(target, env, home), true);
assert.equal(isBlockedTestPath(target, env, home), true);
`,
      { ...localEnv, GITHUB_ACTIONS: "true", RUNNER_TEMP: unsafeRunnerTemp },
    );
    assert.equal(ciUnsafe.status, 0, `${unsafeRunnerTemp}: ${ciUnsafe.stderr || ciUnsafe.stdout}`);
  }
});

void test("F3: missing HOME with unavailable supervisor returns 0 outside NODE_TEST_CONTEXT", () => {
  const result = runNode(
    `
import assert from "node:assert/strict";
import { runServiceInstall } from ${JSON.stringify(SERVICE_INSTALL_URL)};
assert.equal(process.env.NODE_TEST_CONTEXT, undefined);
assert.equal(runServiceInstall("install", false, {}, "win32"), 0);
assert.equal(runServiceInstall("install", false, { PATH: "/nonexistent-ao-no-systemctl" }, "linux"), 0);
`,
    {
      HOME: "/nonexistent-ao-decoy-home",
      CODEX_HOME: "/nonexistent-ao-decoy-home/codex",
      CLAUDE_CONFIG_DIR: "/nonexistent-ao-decoy-home/claude",
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, pythonRegex("no supported user supervisor is available"));
});
