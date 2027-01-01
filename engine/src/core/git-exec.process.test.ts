// Differential test: Python _run_git and runGit return the same code and text.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { gitEnv, runGit, spawnExec, spawnUtf8Exec } from "./entry.ts";

const root = new URL("../../../", import.meta.url);
const reference = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
repo, calls = json.load(sys.stdin)
print(json.dumps([list(orch._run_git(repo, *argv)) for argv in calls]))
`;

void test("runs git like the Python reference", () => {
  const repo = mkdtempSync(join(tmpdir(), "core-git-"));
  const env = { ...gitEnv(process.env), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => runGit(spawnExec, args, { cwd: repo, env });
  try {
    writeFileSync(join(repo, "crlf.txt"), "one\r\ntwo\rthree\n");
    writeFileSync(join(repo, "café ☕.txt"), "unicode\n");
    writeFileSync(join(repo, "bom.txt"), Uint8Array.of(0xef, 0xbb, 0xbf, 0x68, 0x69, 0x0a));
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["add", "."],
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "commit",
        "-q",
        "-m",
        "first; echo no-shell",
      ],
    ]) {
      const setup = git(...args);
      assert.equal(setup.code, 0, setup.text);
    }
    const calls = [
      ["log", "-1", "--format=%s"],
      ["show", "HEAD:crlf.txt"],
      ["show", "HEAD:bom.txt"],
      ["ls-files", "-z"],
      ["-c", "core.quotePath=true", "ls-files"],
      ["cat-file", "-t", "0000000000000000000000000000000000000000"],
      ["rev-parse", "--verify", "missing-branch"],
      ["not-a-command"],
      ["status", "--porcelain"],
    ];
    const result = spawnSync("python3", ["-c", reference], {
      cwd: root,
      encoding: "utf8",
      env: { ...env, PYTHONIOENCODING: "utf-8" },
      input: JSON.stringify([repo, calls]),
    });
    assert.equal(result.status, 0, result.stderr);
    const expected = JSON.parse(result.stdout) as unknown[];
    calls.forEach((args, index) => {
      const actual = git(...args);
      assert.deepEqual([actual.code, actual.text], expected[index], args.join(" "));
    });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// A 401 server in its own process: spawnSync blocks this event loop while git runs.
const server = String.raw`
const http = require("node:http");
const s = http.createServer((_, res) => {
  res.writeHead(401, { "WWW-Authenticate": 'Basic realm="t"' });
  res.end();
});
s.listen(0, "127.0.0.1", () => process.stdout.write(String(s.address().port) + "\n"));
`;

void test("never runs askpass helpers when credentials are requested", async () => {
  const dir = mkdtempSync(join(tmpdir(), "core-askpass-"));
  const child = spawn(process.execPath, ["-e", server], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = await new Promise<string>((done) => {
      child.stdout.once("data", (chunk: Buffer) => {
        done(chunk.toString().trim());
      });
    });
    const log = join(dir, "askpass.log");
    const helper = join(dir, "askpass.sh");
    writeFileSync(log, "");
    writeFileSync(helper, `#!/bin/sh\necho ran >> '${log}'\necho secret\n`);
    chmodSync(helper, 0o755);
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ASKPASS: helper,
      SSH_ASKPASS: helper,
      SSH_ASKPASS_REQUIRE: "force",
      DISPLAY: ":0",
    };
    const url = `http://127.0.0.1:${port}/repo.git`;
    const result = runGit(spawnExec, ["-c", `core.askPass=${helper}`, "ls-remote", url], {
      cwd: dir,
      env,
    });
    assert.equal(readFileSync(log, "utf8"), "");
    assert.equal(result.code, 128, result.text);
    assert.ok(result.text.includes("terminal prompts disabled"), result.text);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("UTF-8 stdin preserves a BOM and non-ASCII text and rejects malformed bytes", () => {
  const run = (input: Uint8Array) =>
    spawnUtf8Exec({
      file: process.execPath,
      args: ["-e", "process.stdin.pipe(process.stdout)"],
      cwd: process.cwd(),
      env: {},
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
      input,
    });
  const input = Buffer.from("\ufeffcafé ☕\n");
  const result = run(input);
  assert.equal(result.kind, "exit");
  assert.deepEqual(result.stdout, input);
  assert.equal(run(Uint8Array.of(0xff)).kind, "error");
});
