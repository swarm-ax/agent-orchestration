import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { stateTree, tree } from "../../slice-router/host-shape/tree.ts";
import { deferOnUnsafeLock, unsafeLock } from "./lock-db.ts";

const file = (path: string, mode = 0o600): void => {
  writeFileSync(path, "");
  chmodSync(path, mode);
};

void test("an absent or private lock database is safe", () => {
  const root = mkdtempSync(join(tmpdir(), "unsafe-lock-"));
  const lock = join(root, "a.lock.sqlite");
  assert.equal(unsafeLock(lock), false);
  file(lock);
  file(lock + "-wal");
  assert.equal(unsafeLock(lock), false);
});

void test("each shape Python refuses defers without touching the tree", () => {
  const shapes: Record<string, (path: string) => void> = {
    mode: (path) => file(path, 0o644),
    readonly: (path) => file(path, 0o400),
    directory: (path) => mkdirSync(path),
    symlink: (path) => symlinkSync("nowhere", path),
    hardlink: (path) => {
      file(path + ".other");
      linkSync(path + ".other", path);
    },
  };
  for (const suffix of ["", "-journal", "-wal", "-shm"])
    for (const [name, make] of Object.entries(shapes)) {
      const root = mkdtempSync(join(tmpdir(), "unsafe-lock-"));
      const lock = join(root, "a.lock.sqlite");
      if (suffix !== "") file(lock);
      make(lock + suffix);
      const before = tree(root);
      assert.throws(
        () => deferOnUnsafeLock(lock),
        { message: "Python names an unsafe lock sidecar" },
        name + suffix,
      );
      assert.deepEqual(tree(root), before);
    }
});

void test("stateTree leaves out only lock files and their sidecars", () => {
  const root = mkdtempSync(join(tmpdir(), "state-tree-"));
  for (const name of ["ledger.jsonl", "a.lock", "b.lock.sqlite", "b.lock.sqlite-wal", "lock.json"])
    file(join(root, name));
  assert.deepEqual(Object.keys(stateTree(root)), [".", "ledger.jsonl", "lock.json"]);
});
