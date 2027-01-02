import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runQueueWatch } from "./cli.ts";
import { isBlockedTestPath, isBlockedTestStateDir } from "./state-dir.ts";

const HEAD = "a".repeat(40);
const WAIT = "action: keep watching with cli.ts wait (or your PR-watch tool)";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => void lines.push(line));
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  /** Exit code and output of one command. */
  const run = (...args: string[]): [number, ...string[]] => {
    lines.length = 0;
    const code = runQueueWatch(args, { HOME: home });
    return [code, ...lines];
  };
  /** Whether anything, the lock included, was ever created. */
  return Object.assign(run, { touched: () => existsSync(join(home, ".local")) });
}

void test("add registers, status lists and remove cancels; shows when the service is stopped", (t) => {
  const run = fixture(t);
  const add = ["add", "1", "--repo", "Org/r", "--head", HEAD.toUpperCase(), "--label", "Land"];
  assert.deepEqual(run(...add, "--thread", "t1"), [0, "registered: org/r#1 thread=t1", WAIT]);
  assert.deepEqual(run("add", "2", "--repo", "o/r", "--thread", "t2"), [
    0,
    "registered: o/r#2 thread=t2",
    WAIT,
  ]);
  assert.deepEqual(run("status"), [
    0,
    "queue-watch: not running",
    "watches: 2",
    `#1 org/r head=${HEAD} thread=t1`,
    "#2 o/r head=- thread=t2",
    "notices waiting for delivery: 0",
    WAIT,
  ]);
  assert.deepEqual(run("remove", "1", "--repo", "oRG/R"), [0, "removed: org/r#1"]);
  assert.deepEqual(run("remove", "1", "--repo", "org/r"), [0, "not registered: org/r#1"]);
  assert.equal(run("status")[2], "watches: 1");
});

void test("what a command cannot use is refused and registers nothing", (t) => {
  const run = fixture(t);
  const add = (pr: string, repo: string, ...rest: string[]) => ["add", pr, "--repo", repo, ...rest];
  const thread = ["--thread", "t1"];
  const usage = "^error: usage: ";
  const cases: [string[], string][] = [
    [["add", "1", ...thread], usage],
    [["status", "", "extra"], usage],
    [add("0", "o/r", ...thread), usage],
    [add("1\n", "o/r", ...thread), usage],
    [add("9007199254740993", "o/r", ...thread), usage],
    [add("1", "o/../r", ...thread), usage],
    [add("1", "o/r\n", ...thread), usage],
    [add("1", `${"o".repeat(40)}/r`, ...thread), usage],
    [add("1", `o/${"r".repeat(101)}`, ...thread), usage],
    [add("1", "o/r"), "action: pass --thread <id>$"],
    [add("1", "o/r", "--thread", " \n"), "action: pass --thread <id>$"],
    [add("1", "o/r", ...thread, "--head", "../../x"), "not a full commit SHA; action: "],
    [add("1", "o/r", ...thread, "--head", ""), "not a full commit SHA; action: "],
    [add("1", "o/r", ...thread, "--head", `${HEAD}\n`), "not a full commit SHA; action: "],
    [["status", "--repo", "o/r"], "^error: status does not use --repo; action: "],
  ];
  for (const [args, message] of cases) {
    const [code, ...lines] = run(...args);
    assert.equal(code, 2, JSON.stringify(args));
    assert.match(lines.at(-1) ?? "", pythonRegex(message));
  }
  // Neither a refusal nor a query creates the state or takes its lock.
  assert.equal(run("status")[2], "watches: 0");
  assert.equal(run("--help")[0], 0);
  assert.equal(run.touched(), false);
});

void test("remove refuses a thread instead of cancelling the watch of another one", (t) => {
  const run = fixture(t);
  run("add", "1", "--repo", "o/r", "--thread", "t1");
  const [code, line = ""] = run("remove", "1", "--repo", "o/r", "--thread", "other");
  assert.equal(code, 2);
  assert.match(line, pythonRegex("^error: remove does not use --thread; action: "));
  assert.equal(run("status")[2], "watches: 1");
});

void test("refuses non-temp decoy paths for CLI commands under NODE_TEST_CONTEXT", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => void lines.push(line));
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  const decoyEnv = {
    NODE_TEST_CONTEXT: "child",
    HOME: "/nonexistent-ao-decoy-home",
    XDG_STATE_HOME: "/nonexistent-ao-custom-xdg-state",
    XDG_CONFIG_HOME: "/nonexistent-ao-custom-xdg-config",
  };
  const commands: string[][] = [
    ["status"],
    ["add", "1", "--repo", "o/r", "--thread", "t1"],
    ["remove", "1", "--repo", "o/r"],
    ["install"],
    ["install", "--apply"],
    ["uninstall"],
    ["uninstall", "--apply"],
  ];
  for (const args of commands) {
    lines.length = 0;
    const code = runQueueWatch(args, decoyEnv);
    assert.equal(code, 2, JSON.stringify(args));
    assert.match(lines.at(-1) ?? "", pythonRegex("refusing to access queue-watch"));
  }
  // TMPDIR=/ override must never widen allowed roots on POSIX
  lines.length = 0;
  const tmpOverrideCode = runQueueWatch(["add", "1", "--repo", "o/r", "--thread", "t1"], {
    ...decoyEnv,
    TMPDIR: "/",
  });
  assert.equal(tmpOverrideCode, 2);
  assert.match(lines.at(-1) ?? "", pythonRegex("refusing to access queue-watch"));
});

void test("refuses symlinked watches, service.lock, or enabled escaping temp state dir", (t) => {
  const state = mkdtempSync(join(tmpdir(), "ao-qw-symlink-state-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const dir = join(state, "agent-orchestration", "queue-watch");
  const env = {
    NODE_TEST_CONTEXT: "child",
    HOME: "/nonexistent-ao-decoy-home",
    XDG_STATE_HOME: state,
  };
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => void lines.push(line));
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  for (const child of ["watches", "service.lock", "enabled"] as const) {
    mkdirSync(dir, { recursive: true });
    const childPath = join(dir, child);
    symlinkSync("/etc", childPath);
    lines.length = 0;
    const code = runQueueWatch(["status"], env);
    assert.equal(code, 2, child);
    assert.match(lines.at(-1) ?? "", pythonRegex("refusing to access queue-watch"));
    rmSync(childPath);
  }
});

void test("isBlockedTestStateDir and isBlockedTestPath guard real home and decoy paths", (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), "ao-qw-pred-"));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const realHome = userInfo().homedir;
  const env = { NODE_TEST_CONTEXT: "child", TMPDIR: "/" };
  assert.equal(
    isBlockedTestStateDir(
      join(realHome, ".local", "state", "agent-orchestration", "queue-watch"),
      env,
      realHome,
    ),
    true,
  );
  assert.equal(
    isBlockedTestPath(join(realHome, ".config", "systemd", "user"), env, realHome),
    true,
  );
  assert.equal(isBlockedTestPath(join(realHome, "Library", "LaunchAgents"), env, realHome), true);
  assert.equal(isBlockedTestStateDir("/nonexistent-ao-custom-xdg-state", env, realHome), true);
  assert.equal(isBlockedTestPath("/nonexistent-ao-custom-xdg-config", env, realHome), true);
  assert.equal(isBlockedTestStateDir(join(tempRoot, "state"), env, realHome), false);
  assert.equal(
    isBlockedTestPath(join(tempRoot, "config", "systemd", "user"), env, realHome),
    false,
  );
});
