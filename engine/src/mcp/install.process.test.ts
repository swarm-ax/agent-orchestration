import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const token = "e".repeat(64);
const url = "http://127.0.0.1:43211/mcp";

// A home directory with a private daemon runtime directory, as `orch daemon` leaves it.
function sandbox(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-mcp-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const runtimeDir = join(dir, "run");
  mkdirSync(home);
  mkdirSync(join(runtimeDir, "ao"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(runtimeDir, "ao", "orchd.runtime.json"),
    JSON.stringify({ http_url: url, token }),
    {
      mode: 0o600,
    },
  );
  const env = { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: runtimeDir };
  const orch = (args: string[], extra: NodeJS.ProcessEnv = {}, cwd?: string) =>
    spawnSync(process.execPath, [cli, "mcp", ...args], {
      encoding: "utf8",
      env: { ...env, ...extra },
      ...(cwd === undefined ? {} : { cwd }),
    });
  return { dir, home, env, orch };
}

const install = ["--install", "--transport", "http", "--harness"];

await test("orch mcp --install writes a Codex config that parses as TOML and holds no token", (t) => {
  const box = sandbox(t);
  const dry = box.orch([...install, "codex", "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(dry.stderr.startsWith("would change: "));
  assert.equal(existsSync(join(box.home, ".codex")), false);
  const run = box.orch([...install, "codex"]);
  assert.equal(run.status, 0, run.stderr);
  const path = join(box.home, ".codex", "config.toml");
  const bytes = readFileSync(path);
  assert.equal(bytes.includes(token), false);
  const read =
    "import sys, tomllib, json; print(json.dumps(tomllib.load(open(sys.argv[1], 'rb'))))";
  const parsed = spawnSync("python3", ["-I", "-c", read, path], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
  assert.deepEqual(JSON.parse(parsed.stdout), {
    mcp_servers: { "agent-orchestration": { url, bearer_token_env_var: "AO_MCP_BEARER" } },
  });
  assert.equal(box.orch([...install, "codex"]).stderr.split(":")[0], "unchanged");
});

await test("the Claude Code headers helper prints the bearer header from the runtime file", (t) => {
  const box = sandbox(t);
  const run = box.orch([...install, "claude"]);
  assert.equal(run.status, 0, run.stderr);
  const bytes = readFileSync(join(box.home, ".claude.json"), "utf8");
  assert.equal(bytes.includes(token), false);
  const doc = JSON.parse(bytes) as { mcpServers: Record<string, { headersHelper: string }> };
  const helper = doc.mcpServers["agent-orchestration"]?.headersHelper ?? "";
  const headers = spawnSync("/bin/sh", ["-c", helper], { encoding: "utf8", env: box.env });
  assert.equal(headers.status, 0, headers.stderr);
  assert.deepEqual(JSON.parse(headers.stdout), { Authorization: `Bearer ${token}` });
});

await test("a config tracked by a repository that git finds through GIT_DIR is refused", (t) => {
  const box = sandbox(t);
  const git = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync("git", args, { encoding: "utf8", env: { ...box.env, ...extra } });
  const dotfiles = join(box.dir, "dotfiles.git");
  assert.equal(git(["init", "-q", "--bare", dotfiles]).status, 0);
  writeFileSync(join(box.home, ".claude.json"), "{}\n");
  const repo = { GIT_DIR: dotfiles, GIT_WORK_TREE: box.home };
  assert.equal(git(["-C", box.home, "add", ".claude.json"], repo).status, 0);
  const run = box.orch([...install, "claude"], repo);
  assert.equal(run.status, 1);
  assert.ok(run.stderr.includes("tracked by git"), run.stderr);
  assert.equal(readFileSync(join(box.home, ".claude.json"), "utf8"), "{}\n");
  // The same repository named by paths relative to the caller's directory.
  const relative = box.orch(
    [...install, "claude"],
    { GIT_DIR: "dotfiles.git", GIT_WORK_TREE: "home" },
    box.dir,
  );
  assert.equal(relative.status, 1);
  assert.ok(relative.stderr.includes("tracked by git"), relative.stderr);
  assert.equal(readFileSync(join(box.home, ".claude.json"), "utf8"), "{}\n");
});

await test("a config inside a git worktree is refused and stdio install is not offered", (t) => {
  const box = sandbox(t);
  assert.equal(spawnSync("git", ["init", "-q", box.home]).status, 0);
  const run = box.orch([...install, "codex"]);
  assert.equal(run.status, 1);
  assert.ok(run.stderr.includes("inside the git worktree"), run.stderr);
  const stdio = box.orch(["--install", "--transport", "stdio", "--harness", "codex"]);
  assert.equal(stdio.status, 2);
  assert.ok(stdio.stderr.includes("stdio keeps its registration"));
});

await test("an unknown harness is a usage error, not a write failure or a crash", (t) => {
  const box = sandbox(t);
  for (const harness of ["codxe", "constructor"]) {
    const run = box.orch([...install, harness]);
    assert.equal(run.status, 2, run.stderr);
    assert.ok(run.stderr.includes("usage: orch mcp"), run.stderr);
  }
});
