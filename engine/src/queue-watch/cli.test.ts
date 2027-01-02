import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runQueueWatch } from "./cli.ts";
import { assertIsolatedTestState, isBlockedTestStateDir } from "./state-dir.ts";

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

void test("test context blocks the decoy host queue-watch state dir even through a symlink", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ao-state-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const decoyHome = join(root, "real-home");
  const linkHome = join(root, "link-home");
  const tempHome = join(root, "temp-home");
  mkdirSync(decoyHome);
  symlinkSync(decoyHome, linkHome);
  const decoyState = join(decoyHome, ".local", "state", "agent-orchestration", "queue-watch");
  const linkState = join(linkHome, ".local", "state", "agent-orchestration", "queue-watch");
  const tempState = join(tempHome, ".local", "state", "agent-orchestration", "queue-watch");

  assert.equal(
    isBlockedTestStateDir(decoyState, { NODE_TEST_CONTEXT: "child-v8" }, decoyHome),
    true,
  );
  assert.equal(
    isBlockedTestStateDir(linkState, { NODE_TEST_CONTEXT: "child-v8" }, decoyHome),
    true,
  );
  assert.equal(
    isBlockedTestStateDir(tempState, { NODE_TEST_CONTEXT: "child-v8" }, decoyHome),
    false,
  );
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => void errors.push(line));
  const blocked = pythonRegex("refusing to access queue-watch state outside a temporary directory");
  assert.throws(
    () => assertIsolatedTestState(linkState, { NODE_TEST_CONTEXT: "child-v8" }, decoyHome),
    blocked,
  );
  // Default host home, custom non-temp XDG_STATE_HOME, install, and uninstall are all blocked.
  const customXdg = "/nonexistent-ao-custom-xdg-state";
  assert.equal(
    isBlockedTestStateDir(customXdg, { NODE_TEST_CONTEXT: "child-v8" }, decoyHome),
    true,
  );
  for (const args of [
    ["status"],
    ["add", "1", "--repo", "o/r", "--thread", "t1"],
    ["remove", "1", "--repo", "o/r"],
    ["install"],
    ["uninstall"],
  ]) {
    errors.length = 0;
    assert.equal(
      runQueueWatch(args, { HOME: userInfo().homedir, NODE_TEST_CONTEXT: "child-v8" }),
      2,
      JSON.stringify(args),
    );
    assert.match(errors[0] ?? "", blocked, JSON.stringify(args));

    errors.length = 0;
    assert.equal(
      runQueueWatch(args, { XDG_STATE_HOME: customXdg, NODE_TEST_CONTEXT: "child-v8" }),
      2,
      JSON.stringify(args),
    );
    assert.match(errors[0] ?? "", blocked, JSON.stringify(args));
  }
  // TMPDIR override pointing to a non-temp parent must NOT bypass the guard.
  const previousTmpdir = process.env["TMPDIR"];
  process.env["TMPDIR"] = "/";
  try {
    errors.length = 0;
    assert.equal(
      runQueueWatch(["add", "1", "--repo", "o/r", "--thread", "t1"], {
        XDG_STATE_HOME: customXdg,
        NODE_TEST_CONTEXT: "child-v8",
      }),
      2,
    );
    assert.match(errors[0] ?? "", blocked);
  } finally {
    if (previousTmpdir === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = previousTmpdir;
  }
  // Symlinked watches child escaping an allowed temp dir must be blocked.
  const escapeRoot = join(root, "escape-state");
  const escapeState = join(escapeRoot, "agent-orchestration", "queue-watch");
  const outsideWatches = join(root, "outside-watches");
  mkdirSync(escapeState, { recursive: true });
  mkdirSync(outsideWatches, { recursive: true });
  symlinkSync(outsideWatches, join(escapeState, "watches"));
  errors.length = 0;
  assert.equal(
    runQueueWatch(["add", "1", "--repo", "o/r", "--thread", "t1"], {
      XDG_STATE_HOME: escapeRoot,
      NODE_TEST_CONTEXT: "child-v8",
    }),
    2,
  );
  assert.match(errors[0] ?? "", blocked);
  assert.equal(existsSync(join(outsideWatches, "o~r~1.json")), false);
});
