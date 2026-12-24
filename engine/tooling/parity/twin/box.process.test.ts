// #617 twin replay T2: what a side's box lets a command do. A run past `timeoutMs` is killed with
// everything it started and ends with exit -1, so a hung side reads as a failure and writes nothing
// later. The command cannot write outside its copy and TMPDIR, sees of /tmp only the paths its call
// names, reaches no network and no socket in /tmp or the user's runtime folder, and holds only the
// call's environment and its TMPDIR; bwrap itself, on the host, gets none of it. These tests need
// bwrap with user namespaces and are skipped, with that reason, where it is missing, unless
// `AO_REQUIRE_ENGINE_SANDBOX=1` says it must work there.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { bwrapWorks, inBox, REFUSAL, type Copy, type Real } from "./box.ts";

const PATH = process.env["PATH"] ?? "/usr/bin:/bin";

/** `check` with a real pair of folders and one copy of them, under a folder in `parent`. */
async function boxed(
  check: (top: string, copy: Copy, real: Real) => void | Promise<void>,
  parent = tmpdir(),
): Promise<void> {
  const top = mkdtempSync(join(parent, "ao-twin-box-"));
  try {
    const real = { config: join(top, "real", "config"), state: join(top, "real", "state") };
    const copy = { root: join(top, "copy"), tmp: join(top, "copy.tmp") };
    for (const folder of [real.config, real.state, copy.tmp])
      mkdirSync(folder, { recursive: true });
    for (const name of ["config", "state"]) mkdirSync(join(copy.root, name), { recursive: true });
    await check(top, copy, real);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

/** The processes whose folder is `cwd`: what a box started there and still runs. */
const runningIn = (cwd: string): string[] =>
  readdirSync("/proc").filter((pid) => {
    try {
      return /^\d+$/u.test(pid) && readlinkSync(`/proc/${pid}/cwd`) === cwd;
    } catch {
      return false;
    }
  });

// A late writer outlives its shell unless the box takes all it started: it would still run, and
// then write its marker.
const late = () =>
  boxed(async (top, copy, real) => {
    const writer = `(sleep 1; echo late > "$TMPDIR/marker") >/dev/null 2>&1 & wait`;
    const call = { cwd: top, env: { PATH }, command: ["sh", "-c", writer] };
    const start = Date.now();
    assert.equal(inBox(copy, real, call, 300).exit, -1);
    assert.ok(Date.now() - start < 5000, "the box died at its time");
    for (let tries = 0; tries < 60 && runningIn(top).length > 0; tries++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(runningIn(top), [], "nothing it started still runs");
    assert.deepEqual(readdirSync(copy.tmp), [], "nothing it started wrote later");
  });

const writes = () =>
  boxed(
    (outside, copy, real) =>
      boxed((top) => {
        writeFileSync(join(outside, "seen"), "seen\n");
        const write = `cat "$1/seen"; for at in "$1" "$2"; do echo x > "$at/new"; done; echo y > "$3"`;
        const into = join(real.config, "copied");
        const command = ["sh", "-c", write, "sh", outside, top, into];
        const ran = inBox(copy, real, { cwd: top, env: { PATH }, command }, 10_000);
        assert.equal(ran.stdout, "seen\n", "a path under /tmp the call names is visible");
        assert.deepEqual(
          [existsSync(join(outside, "new")), existsSync(join(top, "new"))],
          [false, false],
        );
        assert.deepEqual(readdirSync(real.config), [], "the real folder is covered by the copy");
        assert.deepEqual(readdirSync(join(copy.root, "config")), ["copied"]);
      }),
    "/tmp",
  );

const reaches = () =>
  boxed(async (top, copy, real) => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    try {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const dial = `import socket; socket.create_connection(("127.0.0.1", ${port}), 2)`;
      const call = { cwd: top, env: { PATH }, command: ["python3", "-I", "-c", dial] };
      assert.notEqual(inBox(copy, real, call, 10_000).exit, 0, "no network");
    } finally {
      server.close();
    }
    const sockets = mkdtempSync(join("/tmp", "ao-twin-socket-"));
    const unix = createServer((socket) => socket.destroy());
    try {
      const path = join(sockets, "s.sock");
      await new Promise<void>((listening) => unix.listen(path, listening));
      const dial = `import socket; socket.socket(socket.AF_UNIX).connect(${JSON.stringify(path)})`;
      const call = { cwd: top, env: { PATH }, command: ["python3", "-I", "-c", dial] };
      assert.notEqual(inBox(copy, real, call, 10_000).exit, 0, "no socket under /tmp");
    } finally {
      unix.close();
      rmSync(sockets, { recursive: true, force: true });
    }
    const runtime = `/run/user/${process.getuid?.() ?? 0}`;
    if (!existsSync(runtime) || readdirSync(runtime).length === 0) return;
    const listed = inBox(
      copy,
      real,
      { cwd: top, env: { PATH }, command: ["ls", "-A", runtime] },
      10_000,
    );
    assert.deepEqual([listed.exit, listed.stdout], [0, ""], "the runtime folder is empty");
  });

const holds = () =>
  boxed((top, copy, real) => {
    const call = { cwd: top, env: { PATH, AO_TWIN_VALUE: "kept" }, command: ["env"] };
    const ran = inBox(copy, real, call, 10_000);
    assert.deepEqual(ran.stdout.split("\n").filter(Boolean).sort(), [
      "AO_TWIN_VALUE=kept",
      `PATH=${PATH}`,
      `PWD=${top}`,
      `TMPDIR=${copy.tmp}`,
    ]);
    const line = inBox(copy, real, { ...call, command: ["cat", "/proc/1/cmdline"] }, 10_000).stdout;
    assert.ok(line.includes("bwrap"), "the box's first process is bwrap");
    assert.equal(line.includes("kept"), false, "no value of the call's environment is on its line");
    const environ = inBox(copy, real, { ...call, command: ["cat", "/proc/1/environ"] }, 10_000);
    assert.deepEqual(
      [environ.exit, environ.stdout],
      [0, ""],
      "bwrap itself runs with no environment",
    );
    const marker = join(copy.tmp, "ran");
    const smuggled = [`/tmp/a\0--bind\0${top}\0/smuggled`];
    const nuls = [{ env: { PATH, X: smuggled[0] ?? "" } }, { env: { PATH }, words: smuggled }];
    for (const nul of [...nuls, { env: { PATH }, command: ["touch", `${marker}\0x`] }])
      assert.equal(
        inBox(copy, real, { cwd: top, command: ["touch", marker], ...nul }, 10_000).exit,
        -1,
      );
    assert.equal(existsSync(marker), false, "an option or word with NUL never reaches bwrap");
    const bare = { cwd: top, env: { PATH: "/nonexistent" }, command: ["/usr/bin/env"] };
    assert.match(
      inBox(copy, real, bare, 10_000).stdout,
      /^PATH=\/nonexistent$/mu,
      "bwrap is found",
    );
  });

void test(
  "a side's box ends with all it started, writes only its copy, and holds only its call",
  { skip: bwrapWorks() ? false : "needs bwrap with user namespaces" },
  async (t) => {
    await t.test("a side that runs past its time is killed with all it started", late);
    await t.test("a side writes only its copy and TMPDIR, and sees its paths in /tmp", writes);
    await t.test("a side reaches no network and no socket in /tmp or the runtime folder", reaches);
    await t.test("a side holds only the call's environment and its own TMPDIR", holds);
  },
);

void test("bwrap works wherever the sandbox is required", () => {
  if (process.env["AO_REQUIRE_ENGINE_SANDBOX"] === "1") assert.equal(bwrapWorks(), true, REFUSAL);
});
