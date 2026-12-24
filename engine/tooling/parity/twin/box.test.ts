// #617 twin replay T2: the bwrap arguments of one side's box. The root is read-only before anything
// is mounted on it, the copy covers the real folders, /tmp stays visible, the user's runtime folder
// is hidden, no environment value is on bwrap's command line, and the box has no network and no
// other processes, and dies with the replay.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import process from "node:process";
import test from "node:test";

import { boxArgs } from "./box.ts";

const COPY = { root: "/w/engine", tmp: "/w/engine.tmp" };
const REAL = {
  config: "/h/.config/agent-orchestration",
  state: "/h/.local/state/agent-orchestration",
};
const CALL = {
  cwd: "/repo",
  env: { HOME: "/h", PATH: "/usr/bin" },
  command: ["python3", "-I", "x"],
};

/** The values that follow `flag` each time it appears. */
function after(args: readonly string[], flag: string, count: number): string[][] {
  const found: string[][] = [];
  args.forEach((arg, at) => {
    if (arg === flag) found.push(args.slice(at + 1, at + 1 + count));
  });
  return found;
}

void test("the root is read-only and the copy covers the real folders", () => {
  const args = boxArgs(COPY, REAL, CALL);
  assert.deepEqual(args.slice(0, 3), ["--ro-bind", "/", "/"]);
  assert.deepEqual(after(args, "--bind", 2), [
    ["/w/engine/config", REAL.config],
    ["/w/engine/state", REAL.state],
    ["/w/engine.tmp", "/w/engine.tmp"],
  ]);
  const runtime = `/run/user/${process.getuid?.() ?? 0}`;
  assert.deepEqual(after(args, "--tmpfs", 1), existsSync(runtime) ? [[runtime]] : []);
});

void test("no value of the call's environment is on bwrap's command line", () => {
  const args = boxArgs(COPY, REAL, CALL);
  for (const flag of ["--clearenv", "--setenv"]) assert.equal(args.includes(flag), false, flag);
  for (const value of Object.values(CALL.env)) assert.equal(args.includes(value), false, value);
  assert.deepEqual(after(args, "--chdir", 1), [["/repo"]]);
});

void test("the box has no network and no other processes, dies with the replay and ends with the command", () => {
  const args = boxArgs(COPY, REAL, CALL);
  for (const flag of ["--unshare-net", "--unshare-pid", "--new-session", "--die-with-parent"])
    assert.ok(args.includes(flag), flag);
  assert.deepEqual(args.slice(-4), ["--", "python3", "-I", "x"]);
  assert.equal(args.indexOf("--"), args.length - 4, "nothing after the command's own arguments");
});
