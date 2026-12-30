import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { openRegularFile, readRegularFile } from "./regular-file.ts";
import { setRpcNoStdin } from "./stdin-handover.ts";

const work = mkdtempSync(join(tmpdir(), "regular-file-"));
after(() => rmSync(work, { recursive: true, force: true }));

void test(
  "the RPC reader refuses a FIFO without consuming its bytes",
  { skip: process.platform !== "linux" },
  () => {
    const path = join(work, "pipe");
    assert.equal(spawnSync("mkfifo", [path]).status, 0);
    const held = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
    const prior = setRpcNoStdin(true);
    try {
      writeSync(held, "queued frame\n");
      assert.throws(() => openRegularFile(path), { code: "EINVAL" });
      assert.throws(() => readRegularFile(path), { code: "EINVAL" });
      const left = Buffer.alloc(64);
      assert.equal(left.toString("utf8", 0, readSync(held, left)), "queued frame\n");
    } finally {
      setRpcNoStdin(prior);
      closeSync(held);
    }
  },
);
