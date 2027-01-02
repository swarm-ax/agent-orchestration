// Differential test: Python _run_git and runGit return the same code and text.
import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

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
      timeoutMs: 10000,
      input,
    });
  const input = Buffer.from("\ufeffcafé ☕\n");
  const result = run(input);
  assert.equal(result.kind, "exit");
  assert.deepEqual(result.stdout, input);
  assert.equal(run(Uint8Array.of(0xff)).kind, "error");
});

void test("long PATH launches the resolved git directly on successive calls", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "core-git-long-path-"));
  const git = join(cwd, "git");
  const path = [...Array.from({ length: 64 }, (_, i) => join(cwd, `missing-${i}`)), cwd].join(":");
  const launched: string[] = [];
  const original = spawnSync;
  const mock = t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof original>) => {
    const [file] = args;
    launched.push(file);
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    writeFileSync(git, "#!/bin/sh\necho resolved\n", { mode: 0o755 });
    for (let i = 0; i < 2; i++) {
      assert.equal(runGit(spawnUtf8Exec, [], { cwd, env: { PATH: path } }).text, "resolved\n");
    }
    assert.deepEqual(launched, [git, git]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    rmSync(cwd, { recursive: true, force: true });
  }
});

void test("git lookup respects PATH order, explicit env, and the child cwd", () => {
  const cwd = mkdtempSync(join(tmpdir(), "core-git-path-"));
  const fixture = (directory: string, name: string, mode = 0o755) => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "git"), `#!/bin/sh\necho ${name}\n`, { mode });
  };
  const other = join(cwd, "other");
  const run = (PATH: string, dir = cwd) => runGit(spawnUtf8Exec, [], { cwd: dir, env: { PATH } });
  try {
    fixture(cwd, "empty");
    fixture(join(cwd, "bin"), "relative");
    fixture(join(other, "bin"), "other");
    fixture(join(cwd, "denied"), "denied", 0o644);
    mkdirSync(join(cwd, "directory", "git"), { recursive: true });
    mkdirSync(join(cwd, "broken"));
    writeFileSync(join(cwd, "broken", "git"), "#!/missing/interpreter\n", { mode: 0o755 });
    assert.equal(run("denied:directory:bin:").text, "relative\n");
    assert.equal(run("broken:bin").text, "relative\n");
    assert.equal(run("bin").text, "relative\n");
    assert.equal(run("bin", other).text, "other\n");
    assert.equal(run("").text, "empty\n");
    assert.equal(run(join(other, "bin")).text, "other\n");
    assert.deepEqual([run("missing").code, run("missing").text], [127, "spawnSync git ENOENT"]);
    assert.equal(run("denied:directory").text, "spawnSync git EACCES");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

void test("git lookup sees PATH entry and permission changes within one process", () => {
  const cwd = mkdtempSync(join(tmpdir(), "core-git-path-changes-"));
  const first = join(cwd, "first", "git");
  const second = join(cwd, "second", "git");
  const install = (file: string, label: string) =>
    writeFileSync(file, `#!/bin/sh\necho ${label}\n`, { mode: 0o755 });
  const run = () => runGit(spawnUtf8Exec, [], { cwd, env: { PATH: "first:second" } });
  try {
    mkdirSync(join(cwd, "first"));
    mkdirSync(join(cwd, "second"));
    install(second, "second");
    assert.equal(run().text, "second\n");
    install(first, "first");
    assert.equal(run().text, "first\n");

    rmSync(second);
    assert.equal(run().text, "first\n");
    install(second, "second");
    rmSync(first);
    assert.equal(run().text, "second\n");
    install(first, "first");
    assert.equal(run().text, "first\n");

    chmodSync(first, 0o644);
    assert.equal(run().text, "second\n");
    chmodSync(first, 0o755);
    assert.equal(run().text, "first\n");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

void test("preserves numeric exit status and stderr on stdin EPIPE", () => {
  const cwd = mkdtempSync(join(tmpdir(), "core-git-epipe-"));
  const bigInput = new TextEncoder().encode("x".repeat(256 * 1024));
  const env = { PATH: `${cwd}:${process.env.PATH ?? "/usr/bin:/bin"}` };
  const errMsg = "error: unknown option `no-lazy-fetch'\n";
  const cases = [
    {
      name: "rc=129",
      script: `#!/bin/sh\nprintf '%s\\n' "error: unknown option \\\`no-lazy-fetch'" >&2\nexit 129\n`,
      status: 129,
      stdout: "",
      stderr: errMsg,
    },
    {
      name: "rc=0",
      script: `#!/bin/sh\nprintf 'ok-out\\n'\nprintf 'ok-err\\n' >&2\nexit 0\n`,
      status: 0,
      stdout: "ok-out\n",
      stderr: "ok-err\n",
    },
  ];
  try {
    for (const c of cases) {
      const shim = join(cwd, "git");
      writeFileSync(shim, c.script, { mode: 0o755 });
      const utf8 = spawnUtf8Exec({
        file: "git",
        args: ["--no-lazy-fetch", "cat-file", "--batch-check"],
        cwd,
        env,
        timeoutMs: 10_000,
        input: bigInput,
      });
      const exact = spawnExec({
        file: shim,
        args: ["--no-lazy-fetch", "cat-file", "--batch-check"],
        cwd,
        env,
        timeoutMs: 10_000,
        input: bigInput,
      });
      for (const [label, outcome] of [
        ["spawnUtf8Exec", utf8],
        ["spawnExec", exact],
      ] as const) {
        assert.equal(outcome.kind, "exit", `${c.name} ${label}: ${JSON.stringify(outcome)}`);
        assert.equal(outcome.status, c.status, `${c.name} ${label} status`);
        assert.equal(Buffer.from(outcome.stdout).toString("utf8"), c.stdout, `${c.name} ${label}`);
        assert.equal(Buffer.from(outcome.stderr).toString("utf8"), c.stderr, `${c.name} ${label}`);
      }
    }
    const py = spawnSync(
      "python3",
      [
        "-c",
        "import json, subprocess, sys; r = subprocess.run([sys.argv[1]], input=b'x' * (256 * 1024), capture_output=True); print(json.dumps([r.returncode, r.stdout.decode(), r.stderr.decode()]))",
        join(cwd, "git"),
      ],
      { cwd, env, encoding: "utf8" },
    );
    assert.equal(py.status, 0, py.stderr);
    assert.deepEqual(JSON.parse(py.stdout), [0, "ok-out\n", "ok-err\n"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
