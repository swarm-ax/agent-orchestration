// #617 twin replay T2: the bwrap arguments of one side's box. The root is read-only before anything
// is mounted on it, the copy covers the real folders, /tmp is empty but for the paths the call
// names, the user's runtime folder is hidden, the environment is only the call's and its TMPDIR, and
// the box has no network and no other processes, and dies with the replay.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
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
  assert.deepEqual(after(args, "--tmpfs", 1), [
    ["/tmp"],
    ...(existsSync(runtime) ? [[runtime]] : []),
  ]);
});

void test("of /tmp the box shows only the paths the call names, read-only", () => {
  const call = {
    ...CALL,
    cwd: "/tmp/w",
    command: ["python3", "-I", "/tmp/o/orch.py", "--plans-dir", "/tmp/p", "/tmpx", "/tmp/w"],
  };
  const args = boxArgs(COPY, REAL, call);
  assert.deepEqual(after(args, "--ro-bind-try", 2), [
    ["/dev/shm", "/dev/shm"],
    ["/tmp/w", "/tmp/w"],
    ["/tmp/o/orch.py", "/tmp/o/orch.py"],
    ["/tmp/p", "/tmp/p"],
  ]);
  assert.ok(args.indexOf("/tmp/w") > args.indexOf("/tmp"), "after the empty /tmp");
});

void test("an engine's box shows the paths its call names, as words or after =", () => {
  const argv = ["land-check", "--receipt", "/tmp/d/r.json", "--plans-dir=/tmp/p"];
  const call = { ...CALL, command: ["/n/node", "/e/call.ts", JSON.stringify(argv)], words: argv };
  assert.deepEqual(after(boxArgs(COPY, REAL, call), "--ro-bind-try", 2).slice(1), [
    ["/tmp/d/r.json", "/tmp/d/r.json"],
    ["/tmp/p", "/tmp/p"],
  ]);
});

void test("a named path shows only when it, and what it leads to, is strictly under /tmp", () => {
  const top = mkdtempSync(join("/tmp", "ao-twin-named-"));
  try {
    symlinkSync("/etc", join(top, "out"));
    symlinkSync(top, join(top, "in"));
    const words = ["/tmp", "/tmp/", "/tmp/.", "/tmp/..", "/tmp/a/../..", "/tmp/a/../b", "rel"];
    words.push(join(top, "out"), join(top, "in"), "/tmpx/y", "--x=/tmp/..");
    words.push(`${"../".repeat(40)}tmp/rel`);
    assert.deepEqual(after(boxArgs(COPY, REAL, { ...CALL, words }), "--ro-bind-try", 2).slice(1), [
      ["/tmp/b", "/tmp/b"],
      [join(top, "in"), join(top, "in")],
    ]);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("the box holds only the call's environment, its own TMPDIR and its folder", () => {
  const args = boxArgs(COPY, REAL, { ...CALL, env: { ...CALL.env, TMPDIR: "/elsewhere" } });
  assert.deepEqual(after(args, "--setenv", 2), [
    ["HOME", "/h"],
    ["PATH", "/usr/bin"],
    ["TMPDIR", "/w/engine.tmp"],
  ]);
  assert.deepEqual(after(args, "--chdir", 1), [["/repo"]]);
});

void test("the box has no network and no other processes, dies with the replay and holds no command", () => {
  const args = boxArgs(COPY, REAL, CALL);
  for (const flag of ["--unshare-net", "--unshare-pid", "--new-session", "--die-with-parent"])
    assert.ok(args.includes(flag), flag);
  assert.equal(args.includes("--"), false, "the command goes on bwrap's command line, after these");
});
