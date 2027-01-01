import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";

const root = new URL("../../../", import.meta.url).pathname;
export const cli = new URL("../cli.ts", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const recorder =
  '#!/bin/sh\nfor arg in "$@"; do printf \'%s\\n\' "$arg"; done > "$RECORD.args"\necho bridge-ran\n';
export const NOW = "2026-03-02T12:00:00+00:00";
const ACTION_CMD = pythonRegex(String.raw`^action: run (.+?) to check whether the write landed`);

const HOOK_SOURCE = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";

const mode = process.env.FAULT_MODE ?? "";
if (mode === "pre-lock") {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (...args) {
    if (String(args[0]).includes("BEGIN IMMEDIATE")) throw new Error("injected pre-write lock fault");
    return exec.apply(this, args);
  };
}
if (mode === "pre-read") {
  const openSync = fs.openSync;
  fs.openSync = function (...args) {
    if (String(args[0]).endsWith("snap.json")) throw new Error("injected pre-write read fault");
    return openSync.apply(fs, args);
  };
  syncBuiltinESMExports();
}
if (mode === "post-close") {
  const close = DatabaseSync.prototype.close;
  DatabaseSync.prototype.close = function () {
    close.call(this);
    throw new Error("injected post-write close fault");
  };
}
if (mode === "post-rotate") {
  let rotated = false;
  const renameSync = fs.renameSync;
  const openSync = fs.openSync;
  fs.renameSync = function (from, to) {
    renameSync.call(fs, from, to);
    if (String(to).includes(".archive-")) rotated = true;
  };
  fs.openSync = function (...args) {
    if (rotated) throw new Error("injected post-rotate fault");
    return openSync.apply(fs, args);
  };
  syncBuiltinESMExports();
}
`;

export const PLAN_TEXT = `# Plan

## Current state
Owner thread: t-1

| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a | First | pending | #1 | no |  | old |  |  |
| b | Second | pending | #2 | yes: pick one |  |  |  |  |

## History
- x
`;

export const PAUSE_PLAN_TEXT = `# Plan

## Current state
Owner thread: t-1

| ID | Item | State | Needs owner |
| --- | --- | --- | --- |
| a | First | pending | no |
`;

export interface Box {
  dir: string;
  home: string;
  cwd: string;
  bin: string;
  hook: string;
  record: string;
  done: () => void;
}

export function sandbox(workName = "work"): Box {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ao-wguard-")));
  const home = join(dir, "home");
  const cwd = join(dir, workName);
  const bin = join(dir, "bin");
  const hook = join(dir, "hook.mjs");
  mkdirSync(join(home, ".config/agent-orchestration"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "python3"), recorder);
  chmodSync(join(bin, "python3"), 0o755);
  writeFileSync(hook, HOOK_SOURCE);
  return {
    dir,
    home,
    cwd,
    bin,
    hook,
    record: join(dir, "record"),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function cleanEnv(
  box: Box,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: box.home,
    XDG_STATE_HOME: join(box.home, ".local/state"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_ENGINE: "ts",
    AO_HOST_ID: "test-host",
    RECORD: box.record,
    PATH: `${box.bin}:/usr/bin:/bin`,
    ...extra,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }
  delete env.T3CODE_THREAD_ID;
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_SESSION_ID;
  return env;
}

export function runCli(
  box: Box,
  args: string[],
  env: Record<string, string | undefined> = {},
  hook = true,
): SpawnSyncReturns<string> {
  const nodeArgs = hook ? ["--import", box.hook, cli, ...args] : [cli, ...args];
  return spawnSync(process.execPath, nodeArgs, {
    cwd: box.cwd,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: cleanEnv(box, env),
  });
}

export function runOracle(
  box: Box,
  args: string[],
  extra: Record<string, string | undefined> = {},
): SpawnSyncReturns<string> {
  return spawnSync("python3", [orch, ...args], {
    cwd: box.cwd,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: cleanEnv(box, {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      _AO_HANDED_OFF: "1",
      ...extra,
    }),
  });
}

export function assertGuardStopped(
  result: SpawnSyncReturns<string>,
  box: Box,
  expectedActionFragment: string,
): string {
  assert.equal(result.status, 1, `expected exit 1, got ${result.status}; stderr=${result.stderr}`);
  assert.equal(result.stdout, "", `expected empty stdout, got: ${result.stdout}`);
  assert.equal(
    existsSync(`${box.record}.args`),
    false,
    "Python bridge must never start after write",
  );
  const lines = result.stderr.split("\n").filter((line) => line !== "");
  const errLine = lines.find((line) => line.startsWith("error: "));
  const actLine = lines.find((line) => line.startsWith("action: "));
  assert.notEqual(errLine, undefined, `missing error: line in stderr: ${result.stderr}`);
  assert.notEqual(actLine, undefined, `missing action: line in stderr: ${result.stderr}`);
  const actionText = actLine ?? "";
  assert.equal(
    actionText.includes(expectedActionFragment),
    true,
    `expected action to include ${JSON.stringify(expectedActionFragment)}, got: ${actionText}`,
  );
  return actionText;
}

export function runActionCheck(
  actLine: string,
  expectedContent: string,
  env: NodeJS.ProcessEnv,
): void {
  const cmd = ACTION_CMD.exec(actLine)?.[1] ?? "";
  assert.notEqual(cmd, "", `could not extract runnable command from: ${actLine}`);
  const check = spawnSync("sh", ["-c", cmd], {
    encoding: "utf8",
    env,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(check.status, 0, `action command failed (${cmd}): ${check.stderr}`);
  assert.equal(
    check.stdout.includes(expectedContent),
    true,
    `action command output missing ${JSON.stringify(expectedContent)}: ${check.stdout}`,
  );
}
