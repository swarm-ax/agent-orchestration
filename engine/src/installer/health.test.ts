import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { tryLockDb } from "../commands/shared/lock-db.ts";
import { readHealth } from "./health.ts";
import { install } from "./install.ts";

type Options = NonNullable<Parameters<typeof install>[1]>;
const TREE = "c".repeat(40);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function sandbox(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "installer-health-"));
  const cache = join(root, "cache");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let downloads = 0;
  const run = (body: string, version = "1.0.0", change: Options = {}) => {
    const url = "https://example.test/orch";
    const asset = { url, sha256: digest(body), bytes: body.length };
    const manifest = {
      engine_version: version,
      release_tag: `engine-v${version}`,
      source_tree: TREE,
      assets: { "linux-x64-gnu": asset },
    };
    return install(manifest, {
      env: { AO_BIN_CACHE_DIR: cache },
      host: { platform: "linux", arch: "x64", glibc: "2.39" },
      fetch: () => {
        downloads++;
        return Promise.resolve(new Response(body));
      },
      selfCheck: () => ({ engine_version: version, source_tree: TREE }),
      ...change,
    });
  };
  return { cache, run, downloads: () => downloads };
}

function rejected(result: Awaited<ReturnType<typeof install>>, reason: string) {
  assert.equal(result.status, "fallback", JSON.stringify(result));
  assert.equal(result.reason, reason, result.detail);
}

await test("native.health.json records each outcome that held the lock, without error text", async (t) => {
  const box = sandbox(t);
  const now = Date.UTC(2026, 0, 2);
  const path = join(box.cache, "native.health.json");
  const release = { version: "1.0.0", target: "linux-x64-gnu", sha256: digest("one") };
  const record = { schema: 1, ...release, updated_at: "2026-01-02T00:00:00.000Z" };
  const env = { AO_BIN_CACHE_DIR: box.cache };
  const secret = { env, now, fetch: () => Promise.reject(new Error("token=hunter2")) };
  rejected(await box.run("one", "1.0.0", secret), "offline");
  const failure = { ...record, status: "fallback", engine: "node", reason: "offline" };
  assert.deepEqual(readHealth(box.cache), failure);
  assert.ok(!fs.readFileSync(path, "utf8").includes("hunter2"));
  assert.deepEqual(fs.readdirSync(box.cache).sort(), ["install.lock.sqlite", "native.health.json"]);
  fs.chmodSync(path, 0o644);
  for (const status of ["installed", "cached"]) {
    assert.equal((await box.run("one", "1.0.0", { now })).status, status);
    const expected = { ...record, status, engine: "native", reason: null };
    assert.deepEqual(readHealth(box.cache), expected);
    assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  }
  const text = fs.readFileSync(path, "utf8");
  const lock = tryLockDb(join(box.cache, "install.lock.sqlite"));
  rejected(await box.run("two", "1.1.0"), "lock_busy");
  lock?.release();
  assert.equal(fs.readFileSync(path, "utf8"), text);
  const valid = JSON.parse(text) as object;
  for (const change of [
    { schema: 2 },
    { status: "fallback" },
    { reason: "offline" },
    { engine: "node" },
    { version: "../1.0.0" },
    { target: "win32-x64" },
    { sha256: "x" },
    { updated_at: "soon" },
  ]) {
    fs.writeFileSync(path, JSON.stringify({ ...valid, ...change }));
    assert.equal(readHealth(box.cache), undefined, JSON.stringify(change));
  }
  // The line the skill launcher writes when its background install fails.
  const fields = `"version":"1.0.0","target":"linux-x64-gnu","sha256":"${release.sha256}"`;
  const line = `{"schema":1,"status":"fallback","engine":"python","reason":"offline",${fields},"updated_at":"2026-01-02T00:00:00Z"}\n`;
  fs.writeFileSync(path, line);
  assert.deepEqual(readHealth(box.cache), JSON.parse(line));
  const swaps: [string, string][] = [
    ["fallback", "installed"],
    ['"offline"', "null"],
    ["python", "pypy"],
  ];
  for (const [from, to] of swaps) {
    fs.writeFileSync(path, line.replace(from, to));
    assert.equal(readHealth(box.cache), undefined, to);
  }
  fs.rmSync(path);
  fs.mkdirSync(path);
  const unwritable = await box.run("one");
  assert.equal(unwritable.status, "cached");
  assert.notEqual(unwritable.health_error, undefined);
});

await test("engine.txt must pin the release of the manifest", async (t) => {
  const box = sandbox(t);
  const line = `1.0.0 linux-x64-gnu ${digest("one")}\n`;
  const other = `1.0.0 linux-x64-musl ${digest("two")}\n`;
  for (const pins of [
    "",
    "\n",
    line.trimEnd(),
    line.replace(digest("one"), digest("two")),
    line.replace("1.0.0", "1.0.1"),
    other,
    line + line,
    line + other.replace("1.0.0", "1.0.1"),
    line.replace("\n", " extra\n"),
    line.replace("\n", "\r\n"),
    line + "../../etc linux-x64-musl " + digest("two") + "\n",
    line + "1.0.0 $(id) " + digest("two") + "\n",
  ]) {
    rejected(await box.run("one", "1.0.0", { pins }), "pin_mismatch");
    assert.equal(readHealth(box.cache)?.reason, "pin_mismatch");
  }
  assert.equal(box.downloads(), 0);
  assert.equal((await box.run("one", "1.0.0", { pins: other + line })).status, "installed");
});
