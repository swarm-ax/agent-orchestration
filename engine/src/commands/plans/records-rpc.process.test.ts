import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";

const work = mkdtempSync(join(tmpdir(), "records-rpc-"));
after(() => rmSync(work, { recursive: true, force: true }));

void test(
  "a thread snapshot swapped for the frame pipe after its lstat leaves the next frame unread",
  { skip: process.platform !== "linux" },
  () => {
    const plain = join(work, "plain");
    writeFileSync(plain, "{}");
    symlinkSync("/dev/stdin", join(work, "plan.threads.json"));
    const pipe = join(work, "frames");
    assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
    const held = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
    try {
      writeSync(held, "next frame\n");
      const url = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
      // A child with the pipe as its stdin, so a blocking read is killed with it. Its lstat still
      // sees the regular file the link replaced.
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const [plan, snapshot, plain] = process.argv.slice(1);
const lstat = fs.lstatSync;
fs.lstatSync = (path, ...rest) => lstat(path === snapshot ? plain : path, ...rest);
syncBuiltinESMExports();
const { setRpcNoStdin } = await import(${url("../../stdin-handover.ts")});
const { readPauseSnapshot } = await import(${url("records.ts")});
setRpcNoStdin(true);
try { readPauseSnapshot(plan); } catch (error) { process.stdout.write(error.message); }`,
          join(work, "plan.md"),
          join(work, "plan.threads.json"),
          plain,
        ],
        {
          encoding: "utf8",
          stdio: [held, "pipe", "pipe"],
          timeout: PROCESS_HANG_TIMEOUT_MS,
          killSignal: "SIGKILL",
        },
      );
      assert.equal(child.signal, null, "the snapshot read blocked on the frame pipe");
      assert.equal(child.stdout, "a pause lists child threads", child.stderr);
      const left = Buffer.alloc(64);
      assert.equal(left.toString("utf8", 0, readSync(held, left)), "next frame\n");
    } finally {
      closeSync(held);
    }
  },
);
