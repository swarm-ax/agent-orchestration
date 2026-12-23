import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { pythonRegex } from "./parity/regex.ts";

const mainUrl = new URL("./main.ts", import.meta.url).href;
const sampleTree = "a".repeat(40);
const versionPattern = pythonRegex(
  "\\A(?:0|[1-9][0-9]{0,8})\\.(?:0|[1-9][0-9]{0,8})\\.(?:0|[1-9][0-9]{0,8})(?:-[0-9A-Za-z]{1,16}(?:\\.[0-9A-Za-z]{1,16}){0,2})?\\Z",
);
const gitTreePattern = pythonRegex("\\A(?:[0-9a-f]{40}|[0-9a-f]{64})\\Z");

function runMain(
  args: string[],
  env: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
  native = false,
  input?: string,
) {
  const override =
    platform === undefined
      ? ""
      : `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`;
  const source = `
    ${override}
    process.argv = [process.argv[0], "main.ts", ...${JSON.stringify(args)}];
    const { main } = await import(${JSON.stringify(mainUrl)});
    process.exitCode = await main(undefined, ${native});
  `;
  return spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH ?? "", ...env },
  });
}

await test("--self-check emits schema 1 JSON when version and source tree are stamped", () => {
  const result = runMain(["--self-check"], {
    AO_BUILD_ENGINE_VERSION: "0.126.0",
    AO_BUILD_SOURCE_TREE: sampleTree,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trimEnd().includes("\n"), false);
  const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.deepEqual(parsed, {
    schema: 1,
    engine_version: "0.126.0",
    source_tree: sampleTree,
    platform: process.platform,
    arch: process.arch,
  });
  assert.match(String(parsed.engine_version), versionPattern);
  assert.match(String(parsed.source_tree), gitTreePattern);
});

await test("--self-check fails closed when build defines are missing or empty", () => {
  for (const env of [
    {},
    { AO_BUILD_ENGINE_VERSION: "0.126.0" },
    { AO_BUILD_SOURCE_TREE: sampleTree },
    { AO_BUILD_ENGINE_VERSION: "", AO_BUILD_SOURCE_TREE: sampleTree },
    { AO_BUILD_ENGINE_VERSION: "0.126.0", AO_BUILD_SOURCE_TREE: "" },
  ] as NodeJS.ProcessEnv[]) {
    const result = runMain(["--self-check"], env);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes("self-check unavailable"), result.stderr);
  }
});

await test("win32 check runs before --self-check", () => {
  const result = runMain(
    ["--self-check"],
    { AO_BUILD_ENGINE_VERSION: "0.126.0", AO_BUILD_SOURCE_TREE: sampleTree },
    "win32",
  );
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.includes("Windows is not supported"), result.stderr);
});

await test("native fallback uses the launcher checkout bridge", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orch-bridge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "bridge.py"), 'print("checkout bridge")\n');
  const result = runMain(["board"], { AO_ENGINE_DIR: dir, AO_NO_DAEMON: "1" }, undefined, true);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "checkout bridge\n");
});

await test("native RPC without daemon uses the checkout bridge", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orch-rpc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "bridge.py"),
    `print('{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"checkout"}}')\n`,
  );
  const result = runMain(["--rpc"], { AO_ENGINE_DIR: dir }, undefined, true);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("checkout"), result.stdout);
});

await test("native bridge resolver ignores relative paths", async () => {
  const { bridge, bridgePath } = await import("./dispatcher.ts");
  const saved = process.env.AO_ENGINE_DIR;
  try {
    process.env.AO_ENGINE_DIR = ".";
    assert.equal(bridgePath(true), bridge);
  } finally {
    if (saved === undefined) delete process.env.AO_ENGINE_DIR;
    else process.env.AO_ENGINE_DIR = saved;
  }
});

await test("native RPC reads daemon settings through the checkout bridge", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orch-rpc-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const assets = join(dir, "assets.yaml");
  const marker = join(dir, "settings-called");
  writeFileSync(assets, "daemon:\n  mode: on\n");
  writeFileSync(
    join(dir, "bridge.py"),
    `import sys
if "--settings" in sys.argv:
 open(${JSON.stringify(marker)}, "w").write("yes")
 print('["off", 1800, null, 4096, 2, "off"]')
else:
 print('{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"checkout"}}')
`,
  );
  const result = runMain(
    ["--rpc"],
    { AO_ENGINE_DIR: dir, AGENT_ORCHESTRATION_ASSETS: assets },
    undefined,
    true,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(marker, "utf8"), "yes");
});

await test("native RPC query falls back when checkout identity cannot be read", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orch-rpc-query-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const assets = join(dir, "assets.yaml");
  writeFileSync(assets, "daemon:\n  mode: on\n");
  writeFileSync(
    join(dir, "bridge.py"),
    `import sys
if "--settings" in sys.argv:
 print('["on", 1800, null, 4096, 2, "off"]')
else:
 print('{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"checkout"}}')
`,
  );
  const result = runMain(
    ["--rpc"],
    { AO_ENGINE_DIR: dir, AGENT_ORCHESTRATION_ASSETS: assets },
    undefined,
    true,
    '{"jsonrpc":"2.0","id":1,"method":"query"}',
  );
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("checkout"), result.stdout);
});
