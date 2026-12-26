import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { withScratchDir } from "../scratch-dir.ts";
import { scratchRoot } from "../scratch-root.ts";

/** Whether this process still has a shell that waits to remove a scratch folder. */
const isWatching = () => {
  const { status, stderr } = spawnSync("pgrep", ["-P", String(process.pid), "-f", "read -r line"]);
  assert.ok(status === 0 || status === 1, String(stderr));
  return status === 0;
};

await test(
  "node: a failed lock leaves neither a folder nor a shell",
  { timeout: 60_000 },
  async (t) => {
    const root = mkdtempSync(join(scratchRoot(), "scratch-lock-"));
    t.after(() => rmSync(root, { recursive: true }));
    // The test runner gives this file its own process.
    Object.assign(process.env, { AO_TEST_TMPDIR: root, AO_SCRATCH_MANAGED_DIR: "" });
    const exec = Reflect.get<DatabaseSync, "exec">(DatabaseSync.prototype, "exec");
    let locks = 0;
    t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      locks += 1;
      if (locks === 1) exec.call(this, sql); // The pruner's lock.
      else {
        assert.equal(isWatching(), true);
        throw new Error("disk I/O error");
      }
    });
    await assert.rejects(
      withScratchDir("t-", 0, () => assert.fail("the work must not run")),
      /disk I\/O error/u,
    );
    assert.equal(locks, 2);
    const [user = ""] = readdirSync(root);
    assert.deepEqual(readdirSync(join(root, user)), [".prune.lock.sqlite"]);
    while (isWatching()) await delay(10);
  },
);
