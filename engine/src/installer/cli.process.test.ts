import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { tryLockDb } from "../commands/shared/lock-db.ts";
import { detectTarget, hostInfo } from "./manifest.ts";

const launcher = new URL("../../../bin/orch", import.meta.url).pathname;
const TREE = "c".repeat(40);
const STUB = `#!/bin/sh
if [ "$1" = --self-check ]; then
  echo '${JSON.stringify({ schema: 1, engine_version: "1.0.0", source_tree: TREE })}'
else
  echo "native $*"
fi
`;

/**
 * The release to install: a stub, or the real binary that `AO_TEST_NATIVE_BINARY` names (built with
 * `pnpm build:native native <file>`), so that `pnpm test` needs no C compiler.
 */
function releaseBinary() {
  const path = process.env.AO_TEST_NATIVE_BINARY ?? "";
  if (path === "") return { bytes: Buffer.from(STUB), version: "1.0.0", tree: TREE };
  const run = spawnSync(path, ["--self-check"], { encoding: "utf8", env: {} });
  const built = JSON.parse(run.stdout) as { engine_version: string; source_tree: string };
  return { bytes: readFileSync(path), version: built.engine_version, tree: built.source_tree };
}

async function sandbox(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-install-cli-")));
  const cache = join(root, "cache");
  const { bytes, version, tree } = releaseBinary();
  const target = detectTarget(hostInfo());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const served = { bytes, requests: [] as string[], location: "" };
  const server = createServer((request, response) => {
    served.requests.push(request.url ?? "");
    if (served.location !== "" && request.url !== served.location)
      response.writeHead(302, { location: served.location });
    response.end(served.bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const manifest = join(root, "manifest.json");
  const url = `https://example.test/releases/orch-${target}`;
  writeFileSync(
    manifest,
    JSON.stringify({
      engine_version: version,
      release_tag: `engine-v${version}`,
      source_tree: tree,
      assets: { [target]: { url, sha256, bytes: bytes.length } },
    }),
  );
  symlinkSync(process.execPath, join(root, "node"));
  const base = {
    PATH: `${root}:/usr/bin:/bin`,
    HOME: root,
    AO_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}/mirror`,
  };
  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(launcher, args, { env: { ...base, ...env }, cwd: root });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    });
  return { root, cache, manifest, served, run, version, target, sha256, tree };
}

function reply(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

const healthOf = (cache: string) => reply(readFileSync(join(cache, "native.health.json"), "utf8"));

await test("orch install downloads, checks and activates a release that bin/orch then runs", async (t) => {
  const box = await sandbox(t);
  writeFileSync(join(box.root, "engine.txt"), `${box.version} ${box.target} ${box.sha256}\n`);
  const install = ["install", "--manifest", box.manifest, "--cache-dir", "cache"];
  const env = { AO_NATIVE: "require" };
  const first = await box.run(install, env);
  assert.equal(first.status, 0, first.stderr);
  const entry = `${box.version}/${box.target}-${box.sha256.slice(0, 12)}`;
  const { status, path } = reply(first.stdout);
  assert.deepEqual({ status, path }, { status: "installed", path: join(box.cache, entry, "orch") });
  assert.deepEqual(box.served.requests, [`/mirror/engine-v${box.version}/orch-${box.target}`]);
  assert.equal(readlinkSync(join(box.cache, "current")), entry);
  const marker = join(box.cache, "current", "orch.verified");
  assert.equal(readFileSync(marker, "utf8"), box.sha256 + "\n");
  const health = healthOf(box.cache);
  assert.equal(statSync(join(box.cache, "native.health.json")).mode & 0o777, 0o600);
  assert.deepEqual(
    [health.status, health.engine, health.version, health.target, health.sha256],
    ["installed", "native", box.version, box.target, box.sha256],
  );

  const native = await box.run(["--self-check"], { ...env, AO_BIN_CACHE_DIR: box.cache });
  assert.deepEqual({ status: native.status, stderr: native.stderr }, { status: 0, stderr: "" });
  const built = reply(native.stdout);
  assert.deepEqual([built.engine_version, built.source_tree], [box.version, box.tree]);

  const again = await box.run([...install, "--offline"], env);
  assert.equal(reply(again.stdout).status, "cached", again.stderr);
  assert.equal(box.served.requests.length, 1);
});

await test("a redirect to a disallowed host is never requested", async (t) => {
  const box = await sandbox(t);
  const install = ["install", "--manifest", box.manifest, "--cache-dir", box.cache];
  box.served.location = "http://0.0.0.0:1/orch";
  const refused = await box.run(install);
  assert.equal(reply(refused.stdout).reason, "offline", refused.stderr);
  assert.ok(refused.stderr.includes("redirect to a disallowed URL"), refused.stderr);
  box.served.location = "/moved";
  assert.equal(reply((await box.run(install)).stdout).status, "installed");
  assert.equal(box.served.requests.at(-1), "/moved");
});

await test("a refused install fails when native is required, and otherwise only for a bad release", async (t) => {
  const box = await sandbox(t);
  const install = ["install", "--manifest", box.manifest, "--cache-dir", box.cache];
  const outcome = async (args: string[], env: Record<string, string>, reason: string) => {
    const result = await box.run([...install, ...args], env);
    assert.equal(reply(result.stdout).reason, reason, result.stderr);
    assert.ok(result.stderr.includes("; action: "), result.stderr);
    assert.ok(!existsSync(join(box.cache, "current")));
    assert.equal(healthOf(box.cache).reason, reason);
    return result.status;
  };
  assert.equal(await outcome(["--offline"], {}, "offline"), 0);
  assert.equal(await outcome(["--offline"], { AO_NATIVE: "require" }, "offline"), 1);
  assert.equal(await outcome(["--require-native"], { AO_OFFLINE: "1" }, "offline"), 1);
  assert.deepEqual(box.served.requests, []);
  const pins = join(box.root, "engine.txt");
  writeFileSync(pins, `${box.version} ${box.target} ${"0".repeat(64)}\n`);
  assert.equal(await outcome([], {}, "pin_mismatch"), 1);
  rmSync(pins);
  box.served.bytes = Buffer.alloc(box.served.bytes.length, "x");
  assert.equal(await outcome([], {}, "sha_mismatch"), 1);
  assert.equal(await outcome(["--require-native"], {}, "sha_mismatch"), 1);
});

await test("orch install and orch gc explain unusable arguments and files", async (t) => {
  const box = await sandbox(t);
  for (const args of [
    ["install"],
    ["install", "--manifest", ""],
    ["install", "--manifest", box.manifest, "--cache-dir", ""],
    ["install", box.manifest],
    ["gc", "--force"],
  ]) {
    const result = await box.run(args);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes(`usage: orch ${args[0]}`), result.stderr);
  }
  const broken = join(box.root, "broken.json");
  writeFileSync(broken, "secret text");
  for (const path of [broken, box.root, join(box.root, "missing")]) {
    const result = await box.run(["install", "--manifest", path]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(`cannot read ${path}`), result.stderr);
    assert.ok(!result.stderr.includes("secret text"), result.stderr);
  }
  const pins = join(box.root, "engine.txt");
  for (const make of [
    () => mkdirSync(pins),
    () => symlinkSync("missing", pins),
    () => writeFileSync(pins, "x".repeat(4097)),
  ]) {
    make();
    const result = await box.run(["install", "--manifest", box.manifest]);
    rmSync(pins, { recursive: true });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`cannot read ${pins}: `), result.stderr);
    assert.ok(!result.stderr.includes(box.manifest), result.stderr);
  }
  assert.deepEqual(box.served.requests, []);
});

await test("orch gc reports, collects and gives way to a running install", async (t) => {
  const box = await sandbox(t);
  const gc = ["gc", "--cache-dir", box.cache];
  const empty = await box.run(gc);
  assert.deepEqual(reply(empty.stdout), {
    status: "collected",
    removed: [],
    kept: [],
    ignored: [],
  });
  assert.ok(!existsSync(box.cache));
  mkdirSync(box.cache);
  const stale = join(box.cache, "orch.tmp.stale");
  symlinkSync("x", join(box.cache, "9.9.9"));
  writeFileSync(stale, "x");
  utimesSync(stale, 1, 1);
  const lockPath = join(box.cache, "install.lock.sqlite");
  const lock = tryLockDb(lockPath);
  for (const args of [gc, [...gc, "--dry-run"]]) {
    const busy = await box.run(args);
    assert.equal(busy.status, 1);
    assert.deepEqual(reply(busy.stdout), { status: "lock_busy" });
  }
  lock?.release();
  const report = { removed: [stale], kept: [], ignored: ["9.9.9"] };
  const dry = await box.run([...gc, "--dry-run"]);
  assert.deepEqual(reply(dry.stdout), { status: "dry_run", ...report });
  assert.ok(existsSync(stale));
  const real = await box.run(gc);
  assert.equal(real.status, 0, real.stderr);
  assert.deepEqual(reply(real.stdout), { status: "collected", ...report });
  assert.equal(statSync(lockPath).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(box.cache).sort(), ["9.9.9", "install.lock.sqlite"]);
  mkdirSync(join(box.cache, "current"));
  const refused = await box.run(gc);
  assert.equal(refused.status, 1);
  assert.ok(refused.stderr.includes("not a link this installer wrote"), refused.stderr);
});
