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

function runServeSubprocess(env: Record<string, string>) {
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { exitQueueWatchService } from ${JSON.stringify(ENTRY_URL)}; await exitQueueWatchService(["--once"], process.env);`,
    ],
    {
      env: { PATH: process.env["PATH"] ?? "", ...env },
      encoding: "utf8",
      timeout: 15_000,
    },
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
