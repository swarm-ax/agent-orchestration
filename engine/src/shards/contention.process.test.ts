import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { LocalShardBackend, nodeShardFs, SHARD_DEFAULTS } from "./entry.ts";

const settings = { ...SHARD_DEFAULTS, layout: "sharded" as const, lockTimeoutMs: 20000 };
const writer = `
const { LocalShardBackend, nodeShardFs, SHARD_DEFAULTS } = await import(process.argv[1]);
const settings = { ...SHARD_DEFAULTS, layout: "sharded", lockTimeoutMs: 20000 };
const store = new LocalShardBackend({ root: process.argv[2], host: "h1", fs: nodeShardFs, settings, now: Date.now });
for (let batch = 0; batch < Number(process.argv[4]); batch++)
  store.append({ host: "h1", repo: "r" }, [{ writer: process.argv[3], batch }, { writer: process.argv[3], batch }]);
`;

function run(root: string, id: number, batches: number): Promise<string> {
  const entry = new URL("./entry.ts", import.meta.url).href;
  const args = ["--input-type=module", "-e", writer, entry, root, String(id), String(batches)];
  const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise((resolve) => child.once("close", (code) => resolve(`${code}${stderr}`)));
}

for (const writers of [2, 8])
  void test(`${writers} processes appending to one new shard keep every stamp`, async () => {
    const root = mkdtempSync(join(tmpdir(), "ao-shard-race-"));
    try {
      const batches = Number(process.env.AO_SHARD_RACE_BATCHES ?? 18);
      const results = await Promise.all(
        Array.from({ length: writers }, (_, id) => run(root, id, batches)),
      );
      assert.deepEqual(
        results,
        Array.from({ length: writers }, () => "0"),
      );
      const store = new LocalShardBackend({
        root,
        host: "h1",
        fs: nodeShardFs,
        settings,
        now: Date.now,
      });
      const { entries, torn } = store.read({ host: "h1", repo: "r" });
      assert.deepEqual(torn, []);
      assert.equal(entries.length, writers * batches * 2);
      const stamps = entries.map((entry) => entry.record.hlc);
      assert.deepEqual(stamps, [...new Set(stamps)].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
