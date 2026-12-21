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
  ShardRewrittenError,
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

void test("unsafe SQLite lock sidecars are refused before the lock is taken", () => {
  const cases: [Kind, Partial<Node>][] = [
    ["other", {}],
    ["symlink", {}],
    ["file", { nlink: 2 }],
    ["file", { mode: 0o644 }],
    ["file", { uid: 0 }],
  ];
  for (const suffix of ["-journal", "-shm", "-wal"])
    for (const [kind, change] of cases) {
      const { fs, store } = setup();
      fs.add(`${dir}/${LOCK_FILE}${suffix}`, kind, 0o600, change);
      assert.throws(() => store.append(shard, [{ n: 1 }]), refused);
      assert.equal(fs.locks, 0);
      assert.equal(fs.handles.size, 0);
    }
  const { fs, store } = setup();
  fs.add(`${dir}/${LOCK_FILE}-wal`, "file", 0o600);
  assert.equal(store.append(shard, [{ n: 1 }]).stamps.length, 1);
});

void test("a shard directory swapped in after a missing check is never opened", () => {
  for (const change of [{ kind: "symlink" as const }, { uid: 0 }, { mode: 0o755 }]) {
    const fs = new MemoryFs();
    const store = new LocalShardBackend({ root: "/root", host: "h1", fs, settings, now: () => 1 });
    fs.add("/root/shards", "directory", 0o700);
    fs.add("/root/shards/h1", "directory", 0o700);
    fs.onMissing = (path) => {
      if (path !== dir) return;
      fs.add(dir, "directory", 0o700, change);
      const data = new TextEncoder().encode('{"hlc":"000000000001-0000-h1","n":9}\n');
      fs.add(`${dir}/${LOG_FILE}`, "file", 0o600, { data });
    };
    assert.deepEqual(store.read(shard).entries, []);
    assert.equal(fs.opens, 0);
    fs.nodes.delete(dir);
    const mark = { ...origin("h1/r"), offset: 5, inode: 9 };
    assert.throws(() => store.read(shard, mark), ShardRewrittenError);
    assert.equal(fs.opens, 0);
  }
});

void test("discover lists only verified private shard directories", () => {
  const listed = (fs: MemoryFs) =>
    new LocalShardBackend({ root: "/root", host: "h1", fs, settings, now: () => 1 }).discover();
  const fs = new MemoryFs();
  for (const repo of ["safe", "foreign", "open"])
    privateDir(fs, "/root", `/root/shards/h1/${repo}`, false);
  privateDir(fs, "/root", "/root/shards/h2/x", false);
  for (const path of ["h1/safe", "h1/foreign", "h1/open", "h2/x"])
    fs.add(`/root/shards/${path}/${LOG_FILE}`, "file", 0o600);
  fs.add("/root/shards/h1/foreign", "directory", 0o700, { uid: 0 });
  fs.add("/root/shards/h1/open", "directory", 0o755);
  fs.add("/root/shards/h2", "directory", 0o755);
  assert.deepEqual(listed(fs), [{ host: "h1", repo: "safe" }]);
  fs.add("/root/shards", "symlink", 0o777);
  assert.deepEqual(listed(fs), []);
});

void test("privateDir rejects dot segments", () => {
  const fs = new MemoryFs();
  for (const path of ["/root/shards/../x", "/root/shards/h1/./r", "/root/shards/h1/.."])
    assert.throws(() => privateDir(fs, "/root", path, false), refused);
});

void test("a sidecar unlinked between open and fstat is accepted; lock and log stay strict", () => {
  const { fs, store } = setup();
  fs.add(`${dir}/${LOCK_FILE}-wal`, "file", 0o600, { nlink: 0 });
  assert.equal(store.append(shard, [{ n: 1 }]).stamps.length, 1);
  for (const name of [LOCK_FILE, LOG_FILE]) {
    const strict = setup();
    strict.fs.add(`${dir}/${name}`, "file", 0o600, { nlink: 0 });
    assert.throws(() => strict.store.append(shard, [{ n: 1 }]), refused);
  }
});

void test("dot segments are rejected before any directory is created or checked", () => {
  const fs = new MemoryFs();
  assert.throws(() => privateDir(fs, "/root", "/root/shards/h1/../x", false), refused);
  assert.equal(fs.lstat("/root/shards"), undefined);
  assert.throws(() => privateDir(fs, "/root", "/root/shards/h9/..", false, false), refused);
});
