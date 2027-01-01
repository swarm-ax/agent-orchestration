import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";

const work = mkdtempSync(join(tmpdir(), "manifest-git-"));
after(() => rmSync(work, { recursive: true, force: true }));

void test(
  "a working-tree file swapped for a FIFO after its lstat fails instead of blocking",
  { skip: process.platform === "win32" },
  () => {
    const path = join(work, "swapped");
    assert.equal(spawnSync("mkfifo", [path]).status, 0);
    const module = new URL("manifest-git.ts", import.meta.url).href;
    // A child, so that a blocking open is killed instead of stopping the runner.
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { hashRegularFile } from ${JSON.stringify(module)};
try { hashRegularFile(process.argv[1]); } catch (error) { process.stdout.write(error.message); }`,
        path,
      ],
      { encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS, killSignal: "SIGKILL" },
    );
    assert.equal(child.signal, null, "the open blocked on the FIFO");
    assert.equal(child.stdout, "working-tree entry changed type during hashing", child.stderr);
  },
);
