import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";

import {
  LocalShardBackend,
  LOCK_FILE,
  LOG_FILE,
  nodeShardFs,
  SHARD_DEFAULTS,
  shardDir,
} from "./entry.ts";

const settings = { ...SHARD_DEFAULTS, layout: "sharded" as const, lockTimeoutMs: 20000 };
const shard = { host: "h1", repo: "r" };
const refused = (error: unknown) =>
  error instanceof Error && error.message.startsWith("Unsafe shard");

function scene(now: () => number = Date.now) {
  const root = fs.mkdtempSync(join(tmpdir(), "ao-shard-fs-"));
  const dir = shardDir(root, shard);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const store = new LocalShardBackend({ root, host: "h1", fs: nodeShardFs, settings, now });
  const keep = join(root, "keep");
  fs.writeFileSync(keep, "keep", { mode: 0o600 });
  return { root, dir, store, keep, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

void test("symlinks at the lock and log are refused without creating or changing a target", () => {
  for (const name of [LOCK_FILE, LOG_FILE])
    for (const dangling of [true, false]) {
      const { root, dir, store, keep, done } = scene();
      try {
        const target = dangling ? join(root, "absent") : keep;
        fs.symlinkSync(target, `${dir}/${name}`);
        assert.throws(() => store.append(shard, [{ n: 1 }]), refused);
        if (name === LOG_FILE) assert.throws(() => store.read(shard), refused);
        assert.equal(fs.existsSync(join(root, "absent")), false);
        assert.equal(fs.readFileSync(keep, "utf8"), "keep");
      } finally {
        done();
      }
    }
});

void test("FIFOs at the log, lock and lock journal are refused at once", () => {
  for (const name of [LOG_FILE, LOCK_FILE, `${LOCK_FILE}-journal`]) {
    const { dir, store, done } = scene();
    try {
      assert.equal(spawnSync("mkfifo", [`${dir}/${name}`]).status, 0);
      const started = performance.now();
      assert.throws(() => store.append(shard, [{ n: 1 }]), refused);
      if (name === LOG_FILE) assert.throws(() => store.read(shard), refused);
      assert.ok(performance.now() - started < 100);
    } finally {
      done();
    }
  }
});

void test("hard-linked or group-readable logs and unsafe shard directories are refused", () => {
  for (const damage of ["link", "chmod", "dir-mode", "dir-link"]) {
    const { root, dir, store, done } = scene();
    try {
      store.append(shard, [{ n: 1 }]);
      const log = `${dir}/${LOG_FILE}`;
      if (damage === "link") fs.linkSync(log, join(root, "copy"));
      if (damage === "chmod") fs.chmodSync(log, 0o644);
      if (damage === "dir-mode") fs.chmodSync(dir, 0o755);
      if (damage === "dir-link") {
        fs.renameSync(`${root}/shards/h1`, `${root}/elsewhere`);
        fs.symlinkSync(`${root}/elsewhere`, `${root}/shards/h1`);
      }
      assert.throws(() => store.append(shard, [{ n: 2 }]), refused);
      assert.throws(() => store.read(shard), refused);
    } finally {
      done();
    }
  }
});

void test("symlinked, hard-linked or group-readable lock sidecars are refused untouched", () => {
  for (const suffix of ["-journal", "-wal", "-shm"])
    for (const damage of ["symlink", "link", "chmod"]) {
      const { root, dir, store, keep, done } = scene();
      try {
        store.append(shard, [{ n: 1 }]);
        const sidecar = `${dir}/${LOCK_FILE}${suffix}`;
        if (damage === "symlink") fs.symlinkSync(keep, sidecar);
        else fs.writeFileSync(sidecar, "", { mode: damage === "chmod" ? 0o644 : 0o600 });
        if (damage === "chmod") fs.chmodSync(sidecar, 0o644);
        if (damage === "link") fs.linkSync(sidecar, join(root, "copy"));
        assert.throws(() => store.append(shard, [{ n: 2 }]), refused);
        assert.equal(fs.readFileSync(keep, "utf8"), "keep");
        assert.equal(store.read(shard).entries.length, 1);
      } finally {
        done();
      }
    }
});

void test("a complete record left without a newline stays torn under a regressed clock", () => {
  const { dir, done } = scene();
  try {
    const store = new LocalShardBackend({
      root: join(dir, "../../.."),
      host: "h1",
      fs: nodeShardFs,
      settings,
      now: () => 5,
    });
    store.append(shard, [{ n: 1 }]);
    fs.appendFileSync(`${dir}/${LOG_FILE}`, '{"hlc":"000001000000-0000-h1","n":2}');
    store.append(shard, [{ n: 3 }]);
    const { entries, torn } = store.read(shard);
    assert.equal(torn.length, 1);
    const stamps = entries.map((entry) => entry.record.hlc);
    assert.deepEqual(stamps, [...stamps].sort());
  } finally {
    done();
  }
});

const swapper = `
const fs = require("node:fs");
const [lock, target, rounds] = process.argv.slice(1);
for (let i = 0; i < Number(rounds); i++) {
  try {
    fs.renameSync(lock, lock + ".real");
    fs.symlinkSync(target, lock + ".link");
    fs.renameSync(lock + ".link", lock);
    fs.renameSync(lock + ".real", lock);
  } catch {}
}
`;

const churner = `
const { DatabaseSync } = require("node:sqlite");
for (let i = 0; i < Number(process.argv[2]); i++) {
  const db = new DatabaseSync(process.argv[1]);
  try { db.exec("BEGIN IMMEDIATE"); db.exec("COMMIT"); } catch {}
  db.close();
}
`;

async function race(script: string, args: string[], store: LocalShardBackend) {
  const child = spawn(process.execPath, ["-e", script, ...args], { stdio: "ignore" });
  const state = { running: true };
  child.once("exit", () => (state.running = false));
  const outcomes = new Map<string, number>();
  while (state.running) {
    let outcome = "ok";
    try {
      store.append(shard, [{ n: 1 }]);
    } catch (error) {
      outcome = refused(error)
        ? "unsafe"
        : error instanceof Error
          ? error.message.slice(0, 20)
          : "?";
    }
    outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (process.env.AO_SHARD_RACE_LOG === "1") console.log(script.length, [...outcomes]);
  return outcomes;
}

void test("a lock path swapped to a symlink never creates or changes the target", async () => {
  for (const dangling of [true, false]) {
    const { root, dir, store, keep, done } = scene();
    try {
      store.append(shard, [{ n: 0 }]);
      const target = dangling ? join(root, "absent") : keep;
      const outcomes = await race(swapper, [`${dir}/${LOCK_FILE}`, target, "2000"], store);
      for (const outcome of outcomes.keys())
        assert.ok(["ok", "unsafe", "Cannot lock shard at"].includes(outcome), outcome);
      assert.equal(fs.existsSync(join(root, "absent")), false);
      assert.equal(fs.readFileSync(keep, "utf8"), "keep");
    } finally {
      done();
    }
  }
});

void test("another process cycling the lock DB never fails an append", async () => {
  const { dir, store, done } = scene();
  try {
    store.append(shard, [{ n: 0 }]);
    const outcomes = await race(churner, [`${dir}/${LOCK_FILE}`, "1500"], store);
    assert.deepEqual([...outcomes.keys()], ["ok"]);
  } finally {
    done();
  }
});

void test("a held shard lock blocks only that shard and is never reopened in-process", () => {
  const { root, dir, store, done } = scene();
  try {
    store.append(shard, [{ n: 0 }]);
    const lock = `${dir}/${LOCK_FILE}`;
    const expected = nodeShardFs.lstat(lock);
    assert.ok(expected !== undefined);
    nodeShardFs.lock(lock, expected, settings, () => {
      assert.equal(store.append({ host: "h1", repo: "cold" }, [{ n: 1 }]).stamps.length, 1);
      assert.throws(
        () => store.append(shard, [{ n: 2 }]),
        (error: unknown) =>
          error instanceof Error && error.message.includes("held in this process"),
      );
    });
    assert.equal(store.append(shard, [{ n: 3 }]).stamps.length, 1);
    assert.equal(fs.existsSync(`${root}/shards/h1/cold/${LOG_FILE}`), true);
  } finally {
    done();
  }
});

const probe = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
try { db.exec("BEGIN IMMEDIATE"); process.stdout.write("ACQUIRED"); } catch (e) { process.stdout.write("BUSY:" + e.errcode); }
db.close();
`;
const external = (lock: string) =>
  spawnSync(process.execPath, ["-e", probe, lock], { encoding: "utf8" }).stdout;

void test("a nested append through an aliased root is refused and keeps the lock held", () => {
  const { root, dir, store, done } = scene();
  try {
    store.append(shard, [{ n: 0 }]);
    fs.mkdirSync(join(root, "real"), { mode: 0o700 });
    fs.symlinkSync(root, join(root, "real", "link"));
    const aliases = [`${root}/`, relative(process.cwd(), root), join(root, "real", "link")];
    const lock = `${dir}/${LOCK_FILE}`;
    const expected = nodeShardFs.lstat(lock);
    assert.ok(expected !== undefined);
    nodeShardFs.lock(lock, expected, settings, () => {
      assert.equal(external(lock), "BUSY:5");
      for (const alias of aliases) {
        const other = new LocalShardBackend({
          root: alias,
          host: "h1",
          fs: nodeShardFs,
          settings,
          now: Date.now,
        });
        assert.throws(
          () => other.append(shard, [{ n: 1 }]),
          (error: unknown) =>
            error instanceof Error && error.message.includes("held in this process"),
        );
        assert.equal(external(lock), "BUSY:5");
      }
    });
  } finally {
    done();
  }
});

void test("lock retries back off in milliseconds", () => {
  const { dir, store, done } = scene();
  try {
    store.append(shard, [{ n: 0 }]);
    const lock = `${dir}/${LOCK_FILE}`;
    const holder = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("BEGIN EXCLUSIVE");
process.stdout.write("locked\\n");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
db.close();
`;
    const child = spawn(process.execPath, ["-e", holder, lock], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const slow = { ...settings, lockRetryMinMs: 50, lockRetryMaxMs: 50 };
    const paced = new LocalShardBackend({
      root: join(dir, "../../.."),
      host: "h1",
      fs: nodeShardFs,
      settings: slow,
      now: Date.now,
    });
    return new Promise<void>((resolve, reject) => {
      child.stdout.once("data", () => {
        const wait = Atomics.wait;
        const count = { waits: 0 };
        Object.defineProperty(Atomics, "wait", {
          configurable: true,
          writable: true,
          value: (array: Int32Array, index: number, value: number, timeout?: number) => {
            count.waits++;
            return wait(array, index, value, timeout);
          },
        });
        try {
          assert.equal(paced.append(shard, [{ n: 1 }]).stamps.length, 1);
          assert.ok(count.waits >= 2 && count.waits <= 12, `retries ${count.waits}`);
          resolve();
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        } finally {
          Object.defineProperty(Atomics, "wait", { value: wait });
        }
      });
    }).finally(() => {
      child.kill();
      done();
    });
  } catch (error) {
    done();
    throw error;
  }
});
