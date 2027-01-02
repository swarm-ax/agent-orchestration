import assert from "node:assert/strict";
import { test } from "node:test";

import {
  GIT_NONINTERACTIVE_ENV,
  decodeOutput,
  gitEnv,
  runGit,
  spawnExec,
  spawnOutcome,
  spawnTextExec,
} from "./entry.ts";
import type { ExecOutcome, ExecRequest } from "./entry.ts";

type SpawnResult = Parameters<typeof spawnOutcome>[0];

const bytes = (text: string) => new TextEncoder().encode(text);
const fake = (outcome: ExecOutcome) => {
  const requests: ExecRequest[] = [];
  return {
    requests,
    exec: (request: ExecRequest) => {
      requests.push(request);
      return outcome;
    },
  };
};
const options = { cwd: "/repo", env: { PATH: "/bin" } };

void test("passes argv without a shell and scrubs the environment", () => {
  const { exec, requests } = fake({
    kind: "exit",
    status: 0,
    stdout: bytes("ok\n"),
    stderr: bytes(""),
  });
  const env = {
    PATH: "/bin",
    HOME: "/home/u",
    GIT_DIR: "/repo/.git",
    GIT_INDEX_FILE: "/hook/index",
    GIT_PREFIX: "sub/",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.pager",
    GIT_EDITOR: "vim",
    UNSET: undefined,
  };
  const result = runGit(exec, ["log", "--format=%s; rm -rf /", "--", "a b"], { cwd: "/repo", env });
  assert.deepEqual(result, {
    code: 0,
    stdoutBytes: bytes("ok\n"),
    stdout: "ok\n",
    stderr: "",
    text: "ok\n",
  });
  assert.deepEqual(requests[0], {
    file: "git",
    args: ["log", "--format=%s; rm -rf /", "--", "a b"],
    cwd: "/repo",
    env: {
      PATH: "/bin",
      HOME: "/home/u",
      GIT_DIR: "/repo/.git",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.pager",
      ...GIT_NONINTERACTIVE_ENV,
    },
    timeoutMs: 60_000,
    input: new Uint8Array(),
  });
  assert.deepEqual(Object.keys(gitEnv({ GIT_DIR: "x", GIT_TRACE: "1" }, ["GIT_TRACE"])).sort(), [
    "GCM_INTERACTIVE",
    "GIT_ASKPASS",
    "GIT_EDITOR",
    "GIT_MERGE_AUTOEDIT",
    "GIT_PAGER",
    "GIT_SEQUENCE_EDITOR",
    "GIT_TERMINAL_PROMPT",
    "GIT_TRACE",
    "PAGER",
    "SSH_ASKPASS",
    "SSH_ASKPASS_REQUIRE",
  ]);
});

void test("maps failures to the Python _run_git codes and text", () => {
  const failed = runGit(
    fake({ kind: "exit", status: 128, stdout: bytes("out\r\n"), stderr: bytes("fatal: x\r") }).exec,
    ["rev-parse", "nope"],
    options,
  );
  assert.deepEqual([failed.code, failed.text], [128, "out\nfatal: x\n"]);
  assert.deepEqual(
    [
      runGit(fake({ kind: "timeout" }).exec, ["fetch"], options).text,
      runGit(fake({ kind: "timeout" }).exec, ["fetch"], options).code,
    ],
    ["git timed out", 124],
  );
  assert.deepEqual(
    runGit(fake({ kind: "error", message: "ENOENT" }).exec, ["x"], options).code,
    127,
  );
  const never = fake({ kind: "timeout" });
  assert.equal(runGit(never.exec, ["status"], { ...options, timeoutMs: 0 }).code, 124);
  assert.equal(runGit(never.exec, ["show", "a\0b"], options).code, 127);
  assert.equal(never.requests.length, 0);
  assert.equal(decodeOutput(Uint8Array.of(0x61, 0xff, 0x0d)), "a\ufffd\n");
});

void test("maps spawnSync results to outcomes", () => {
  const base = { pid: 1, output: [], stdout: Buffer.from("o"), stderr: Buffer.from("e") };
  const result = (fields: Partial<SpawnResult>): SpawnResult => ({
    ...base,
    status: null,
    signal: null,
    ...fields,
  });
  const timeout = Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
  const missing = Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" });
  const epipe = Object.assign(new Error("spawnSync git EPIPE"), { code: "EPIPE" });
  assert.deepEqual(spawnOutcome(result({ error: timeout })), { kind: "timeout" });
  assert.deepEqual(spawnOutcome(result({ error: missing })), {
    kind: "error",
    message: "spawnSync git ENOENT",
  });
  assert.deepEqual(spawnOutcome(result({ error: epipe, status: 129 })), {
    kind: "exit",
    status: 129,
    stdout: base.stdout,
    stderr: base.stderr,
  });
  assert.deepEqual(spawnOutcome(result({ error: epipe, status: 0 })), {
    kind: "exit",
    status: 0,
    stdout: base.stdout,
    stderr: base.stderr,
  });
  assert.deepEqual(spawnOutcome(result({ error: epipe, status: null, signal: null })), {
    kind: "error",
    message: "spawnSync git EPIPE",
  });
  assert.deepEqual(spawnOutcome(result({ error: epipe, status: null, signal: "SIGTERM" })), {
    kind: "error",
    message: "spawnSync git EPIPE",
  });
  assert.deepEqual(spawnOutcome(result({ signal: "SIGTERM" })), {
    kind: "exit",
    status: -15,
    stdout: base.stdout,
    stderr: base.stderr,
  });
  assert.equal(spawnOutcome(result({ status: 3 })).kind, "exit");
});

void test("normalises timeouts like _run_git and rejects NUL in cwd and env", () => {
  const ok = { kind: "exit", status: 0, stdout: bytes(""), stderr: bytes("") } as const;
  const timeouts = [0.5, 1234.5, Number.POSITIVE_INFINITY, Number.NaN].map((timeoutMs) => {
    const { exec, requests } = fake(ok);
    assert.equal(runGit(exec, ["status"], { ...options, timeoutMs }).code, 0);
    return requests[0]?.timeoutMs;
  });
  assert.deepEqual(timeouts, [1, 1235, undefined, undefined]);
  const never = fake(ok);
  for (const bad of [
    { cwd: "/re\0po", env: {} },
    { cwd: "/repo", env: { "BAD\0KEY": "x" } },
    { cwd: "/repo", env: { KEY: "va\0lue" } },
  ]) {
    assert.deepEqual(
      [runGit(never.exec, ["status"], bad).code, runGit(never.exec, ["status"], bad).text],
      [127, "embedded null byte"],
    );
  }
  assert.equal(never.requests.length, 0);
});

void test("spawnExec never throws on arguments spawnSync rejects", () => {
  const request = { file: "git", args: ["--version"], cwd: "/", env: {}, input: new Uint8Array() };
  for (const extra of [
    { timeoutMs: 0.5 },
    { timeoutMs: -1 },
    { cwd: "/\0" },
    { env: { "A\0": "b" } },
  ]) {
    const outcome = spawnExec({ ...request, timeoutMs: undefined, ...extra });
    assert.equal(outcome.kind, "error");
  }
});

await test("the text-only runner refuses input instead of altering it", () => {
  const outcome = spawnTextExec({
    file: "git",
    args: ["--version"],
    cwd: ".",
    env: {},
    timeoutMs: 1000,
    input: Uint8Array.of(0xff),
  });
  assert.equal(outcome.kind, "error");
});
