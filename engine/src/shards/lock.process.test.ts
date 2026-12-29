import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { waitForClose } from "../../tooling/test-child.ts";
import { LocalShardBackend, LOCK_FILE, nodeShardFs, SHARD_DEFAULTS, shardDir } from "./entry.ts";

const holder = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("BEGIN EXCLUSIVE");
process.stdout.write("locked\\n");
setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, Number(process.argv[2]));
`;

async function hold(path: string, ms: number) {
  const child = spawn(process.execPath, ["-e", holder, path, String(ms)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", () => {
      resolve();
    });
  });
  return child;
}

void test("shard locks wait out an external lock longer than SQLite's busy timeout", async () => {
  const root = mkdtempSync(join(tmpdir(), "ao-shard-lock-"));
  try {
    const shard = { host: "h1", repo: "r" };
    const settings = { ...SHARD_DEFAULTS, layout: "sharded" as const, lockTimeoutMs: 6000 };
    const store = new LocalShardBackend({
      root,
      host: "h1",
      fs: nodeShardFs,
      settings,
      now: Date.now,
    });
    const lock = `${shardDir(root, shard)}/${LOCK_FILE}`;
    mkdirSync(shardDir(root, shard), { recursive: true, mode: 0o700 });
    writeFileSync(lock, "", { mode: 0o600 });
    const waited = await hold(lock, 1500);
    try {
      assert.equal(store.append(shard, [{ n: 1 }]).stamps.length, 1);
    } finally {
      await waitForClose(waited);
    }
    const short = new LocalShardBackend({
      root,
      host: "h1",
      fs: nodeShardFs,
      settings: { ...settings, lockTimeoutMs: 1200 },
      now: Date.now,
    });
    const stuck = await hold(lock, 4000);
    try {
      assert.throws(
        () => short.append(shard, [{ n: 2 }]),
        (error: unknown) => error instanceof Error && error.message.includes("lock_timeout_ms"),
      );
    } finally {
      stuck.kill();
      await waitForClose(stuck);
    }
    assert.equal(short.append(shard, [{ n: 3 }]).stamps.length, 1);
    assert.deepEqual(
      store.read(shard).entries.map((entry) => entry.record.n),
      [1, 3],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
