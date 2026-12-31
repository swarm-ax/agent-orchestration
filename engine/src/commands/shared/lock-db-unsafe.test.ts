import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { stateTree, tree } from "../../slice-router/host-shape/tree.ts";
import { deferOnUnsafeLock, holdLockDb, unsafeLock, usableLockDb } from "./lock-db.ts";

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

void test("a lock database is usable exactly when it can be taken", () => {
  const sql = (path: string, text: string): void => {
    file(path);
    const db = new DatabaseSync(path);
    db.exec(text);
    db.close();
  };
  const guard = "CREATE TABLE guard(id INTEGER PRIMARY KEY); PRAGMA user_version=";
  const shapes: Record<string, [boolean, (path: string) => void]> = {
    absent: [true, () => {}],
    empty: [true, file],
    taken: [true, (path) => holdLockDb(path).release()],
    "no database": [false, (path) => writeFileSync(path, "bad".repeat(300), { mode: 0o600 })],
    "another schema": [false, (path) => sql(path, "CREATE TABLE other(id)")],
    "another version": [false, (path) => sql(path, guard + "2; INSERT INTO guard VALUES(1)")],
    "no guard row": [false, (path) => sql(path, guard + "1")],
  };
  for (const [name, [usable, make]] of Object.entries(shapes)) {
    const root = mkdtempSync(join(tmpdir(), "usable-lock-"));
    const lock = join(root, "a.lock.sqlite");
    make(lock);
    const before = tree(root);
    assert.equal(usableLockDb(lock), usable, name);
    assert.deepEqual(tree(root), before, name);
    if (usable) {
      holdLockDb(lock).release();
      // Another writer keeps even readers out for now, which is no reason to refuse.
      const writer = new DatabaseSync(lock);
      writer.exec("BEGIN EXCLUSIVE");
      assert.equal(usableLockDb(lock), true, name + ", held");
      writer.close();
    } else assert.throws(() => holdLockDb(lock), name);
    // Beside a journal the file alone proves nothing, so the lock itself decides.
    file(lock + "-journal");
    assert.equal(usableLockDb(lock), true, name);
  }
});

void test("stateTree leaves out only lock files and their sidecars", () => {
  const root = mkdtempSync(join(tmpdir(), "state-tree-"));
  for (const name of ["ledger.jsonl", "a.lock", "b.lock.sqlite", "b.lock.sqlite-wal", "lock.json"])
    file(join(root, name));
  assert.deepEqual(Object.keys(stateTree(root)), [".", "ledger.jsonl", "lock.json"]);
});
