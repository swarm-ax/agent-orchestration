import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { detectTarget, hostInfo, parseManifest } from "../src/installer/host-info.ts";
import { TARGETS } from "./release-manifest.ts";

const generator = new URL("./release-manifest.ts", import.meta.url).pathname;
const launcher = new URL("../../bin/orch", import.meta.url).pathname;
const VERSION = "1.2.3";
const TREE = "c".repeat(40);
const BASE = `https://example.test/releases/download/engine-v${VERSION}`;
const BUILT = JSON.stringify({ schema: 1, engine_version: VERSION, source_tree: TREE });

function run(command: string, args: string[], env: Record<string, string>) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(command, args, { env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    },
  );
}

await test("bin/orch installs and runs a generated release from an HTTP mirror", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "release-manifest-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, "out");
  const pairs = TARGETS.map((target) => {
    const path = join(root, `agent-orchestration-${target}`);
    writeFileSync(path, `#!/bin/sh\necho '${BUILT}' # ${target}\n`);
    return `${target}=${path}`;
  });
  const bundle = join(root, "agent-orchestration-node.mjs");
  writeFileSync(bundle, "console.log('bundle');\n");
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root };
  const usage = await run(process.execPath, [generator, VERSION, TREE, BASE, out], env);
  assert.equal(usage.status, 1);
  assert.ok(usage.stderr.startsWith("usage: "), usage.stderr);
  assert.ok(!existsSync(out));
  const made = await run(
    process.execPath,
    [generator, VERSION, TREE, BASE, out, "--node", bundle, ...pairs],
    env,
  );
  assert.equal(made.status, 0, made.stderr);
  const manifestDoc = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Record<
    string,
    unknown
  >;
  assert.ok(manifestDoc.node !== undefined, "manifest.json must carry node entry");
  assert.equal(
    readFileSync(join(out, "engine.txt"), "utf8").trim().split("\n").length,
    TARGETS.length,
  );

  // A 64-digit source hash seals the manifest instead of naming a tree.
  const sealedOut = join(root, "sealed");
  const hash = "a".repeat(64);
  const sealed = await run(
    process.execPath,
    [generator, VERSION, `sha256:${hash}`, BASE, sealedOut, "--node", bundle, ...pairs],
    env,
  );
  assert.equal(sealed.status, 0, sealed.stderr);
  const sealedManifest = parseManifest(
    JSON.parse(readFileSync(join(sealedOut, "manifest.json"), "utf8")),
  );
  assert.deepEqual([sealedManifest.sourceHash, sealedManifest.sourceTree], [hash, undefined]);

  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    response.end(readFileSync(join(root, url.slice(url.lastIndexOf("/") + 1))));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");

  // The launcher reads the engine.txt beside itself, so run a copy that has the generated one.
  const bin = join(root, "checkout", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "engine.txt"), readFileSync(join(out, "engine.txt")));
  writeFileSync(join(bin, "orch"), readFileSync(launcher), { mode: 0o755 });
  const native = { ...env, AO_BIN_CACHE_DIR: join(root, "cache"), AO_NATIVE: "require" };
  const mirror = { ...native, AO_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}/mirror` };
  const install = ["install", "--manifest", join(out, "manifest.json")];
  const installed = await run(launcher, install, mirror);
  assert.equal(installed.status, 0, installed.stderr);
  const target = detectTarget(hostInfo());
  assert.deepEqual(requests, [`/mirror/engine-v${VERSION}/agent-orchestration-${target}`]);
  const checked = await run(join(bin, "orch"), ["--self-check"], native);
  assert.deepEqual(checked, { status: 0, stdout: BUILT + "\n", stderr: "" });
});
