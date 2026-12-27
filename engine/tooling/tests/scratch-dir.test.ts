import assert from "node:assert/strict";
import fs, { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { pruneRoots, withScratchDir } from "../scratch-dir.ts";
import { scratchRoot } from "../scratch-root.ts";

/** Points this process at `root` until the test ends. */
function useRoot(t: TestContext, root: string): void {
  const names = ["AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR"];
  const saved = names.map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, { AO_TEST_TMPDIR: root, AO_SCRATCH_MANAGED_DIR: "" });
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  });
}

await test("a folder that a pruner took is replaced", async (t) => {
  const make = mkdtempSync;
  const root = make(join(scratchRoot(), "scratch-dir-"));
  useRoot(t, root);
  const exec = Reflect.get<DatabaseSync, "exec">(DatabaseSync.prototype, "exec");
  const taken: string[] = [];
  const pruner: DatabaseSync[] = [];
  t.after(() => {
    fs.mkdtempSync = make;
    syncBuiltinESMExports();
    for (const db of pruner) db.close();
    rmSync(root, { recursive: true });
  });
  fs.mkdtempSync = ((prefix: string) => {
    const path = make(prefix);
    taken.push(path);
    if (taken.length === 1) {
      // The pruner still holds the lock.
      const db = new DatabaseSync(join(path, ".owner.lock.sqlite"));
      db.exec("BEGIN IMMEDIATE");
      pruner.push(db);
    }
    // The pruner removed the folder before the lock file was created.
    if (taken.length === 2) rmSync(path, { recursive: true });
    return path;
  }) as typeof mkdtempSync;
  syncBuiltinESMExports();
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    // The pruner removed the folder between the open and the lock.
    if (taken.length === 3) rmSync(taken[2] ?? "", { recursive: true, force: true });
  });
  await withScratchDir("t-", 0, (path) => {
    assert.equal(taken.length, 4);
    assert.equal(path, taken[3]);
    const names = readdirSync(dirname(path)).filter((name) => name.startsWith("t-"));
    assert.deepEqual(names, [basename(path)]);
  });
});

await test("an explicit root keeps the pruner inside it", (t) => {
  useRoot(t, "/explicit");
  assert.deepEqual(pruneRoots("/explicit"), ["/explicit"]);
  process.env["AO_TEST_TMPDIR"] = "";
  const shared = ["/run/agent-test-tmp", "/var/tmp", "/tmp", "/dev/shm"];
  assert.deepEqual(pruneRoots("/root"), ["/root", ...shared]);
});
