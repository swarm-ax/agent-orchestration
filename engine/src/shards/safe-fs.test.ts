import assert from "node:assert/strict";
import { test } from "node:test";

import {
  LocalShardBackend,
  LOCK_FILE,
  LOG_FILE,
  origin,
  privateDir,
  readLog,
  SHARD_DEFAULTS,
  shardDir,
  UnsafeShardPath,
} from "./entry.ts";
import { MemoryFs, type Kind, type Node } from "./memory-fs.test.ts";

const shard = { host: "h1", repo: "r" };
const dir = shardDir("/root", shard);
const settings = { ...SHARD_DEFAULTS, layout: "sharded" as const };

function setup() {
  const fs = new MemoryFs();
  const store = new LocalShardBackend({ root: "/root", host: "h1", fs, settings, now: () => 1 });
  privateDir(fs, "/root", dir, false);
  return { fs, store };
}

const refused = (error: unknown) => error instanceof UnsafeShardPath;

void test("a symlink at the lock or log path is refused without touching its target", () => {
  for (const name of [LOCK_FILE, LOG_FILE]) {
    const { fs, store } = setup();
    fs.add(`${dir}/${name}`, "symlink", 0o777);
    fs.add("/root/target", "file", 0o600, { data: new TextEncoder().encode("keep") });
    assert.throws(() => store.append(shard, [{ n: 1 }]), refused);
    if (name === LOG_FILE) assert.throws(() => store.read(shard), refused);
    assert.equal(fs.text("/root/target"), "keep");
    assert.equal(fs.handles.size, 0);
  }
});

void test("unsafe shard directories are refused before any file is opened", () => {
  const cases: [string, Partial<Node>][] = [
    ["symlink", { kind: "symlink" }],
    ["other owner", { uid: 0 }],
    ["mode 0755", { mode: 0o755 }],
  ];
  for (const [, change] of cases) {
    const fs = new MemoryFs();
    const store = new LocalShardBackend({ root: "/root", host: "h1", fs, settings, now: () => 1 });
    fs.add("/root/shards", "directory", 0o700);
    fs.add("/root/shards/h1", "directory", 0o700, change);
    assert.throws(() => store.append(shard, [{ n: 1 }]), refused);
    assert.throws(() => store.read(shard), refused);
    assert.equal(fs.opens, 0);
  }
});

void test("FIFOs, hard links and group-readable files are refused, never read", () => {
  const cases: [string, Kind, Partial<Node>][] = [
    [LOG_FILE, "other", {}],
    [LOCK_FILE, "other", {}],
    [LOG_FILE, "file", { nlink: 2 }],
    [LOG_FILE, "file", { mode: 0o644 }],
    [LOCK_FILE, "file", { uid: 0 }],
  ];
  for (const [name, kind, change] of cases) {
    const { fs, store } = setup();
    fs.add(`${dir}/${name}`, kind, 0o600, change);
    assert.throws(() => store.append(shard, [{ n: 1 }]), refused);
    if (name === LOG_FILE)
      assert.throws(() => readLog(fs, `${dir}/${name}`, origin("h1/r")), refused);
    assert.equal(fs.handles.size, 0);
  }
});

void test("a lock path swapped after its check is refused by the lock contract", () => {
  const { fs, store } = setup();
  fs.beforeLock = (path) => {
    fs.add(path, "symlink", 0o777);
  };
  assert.throws(() => store.append(shard, [{ n: 1 }]), refused);
  assert.equal(fs.lstat(`${dir}/${LOG_FILE}`), undefined);
});

void test("private directories are created 0700 and synced when durable", () => {
  const fs = new MemoryFs();
  privateDir(fs, "/root", dir, true);
  assert.deepEqual(fs.synced, ["/root", "/root/shards", "/root/shards/h1"]);
  assert.equal(fs.lstat(dir)?.mode, 0o700);
  assert.throws(() => privateDir(fs, "/root", "/elsewhere", false), RangeError);
});
