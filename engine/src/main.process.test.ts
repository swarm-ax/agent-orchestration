import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "./parity/regex.ts";

const home = mkdtempSync(join(tmpdir(), "orch-main-home-"));
after(() => rmSync(home, { recursive: true, force: true }));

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
    env: { HOME: home, PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", ...env },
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
  const result = runMain(["board"], { AO_ENGINE_DIR: dir }, undefined, true);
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

await test("native engine resolver ignores relative paths", async () => {
  const { bridge, engineDir } = await import("./dispatcher.ts");
  const saved = process.env.AO_ENGINE_DIR;
  try {
    process.env.AO_ENGINE_DIR = ".";
    assert.equal(join(engineDir(true), "bridge.py"), bridge);
  } finally {
    if (saved === undefined) delete process.env.AO_ENGINE_DIR;
    else process.env.AO_ENGINE_DIR = saved;
  }
});

await test("native engine directory is normalized like the bridge path", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orch-norm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const engine = join(dir, "engine");
  mkdirSync(engine);
  writeFileSync(join(engine, "bridge.py"), 'print("normalized bridge")\n');
  const { engineDir } = await import("./dispatcher.ts");
  const saved = process.env.AO_ENGINE_DIR;
  try {
    for (const raw of [`${dir}/missing/../engine`, `${engine}/`, `${engine}//`]) {
      process.env.AO_ENGINE_DIR = raw;
      assert.equal(engineDir(true), engine);
      const result = runMain(["board"], { AO_ENGINE_DIR: raw }, undefined, true);
      assert.equal(result.stdout, "normalized bridge\n", result.stderr);
    }
    process.env.AO_ENGINE_DIR = "/";
    assert.equal(engineDir(true), "/");
  } finally {
    if (saved === undefined) delete process.env.AO_ENGINE_DIR;
    else process.env.AO_ENGINE_DIR = saved;
  }
});

await test("native RPC query falls back when checkout identity cannot be read", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orch-rpc-query-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const engine = join(dir, "engine");
  const skill = join(dir, "skills", "agent-orchestration", "SKILL.md");
  mkdirSync(engine);
  mkdirSync(join(dir, "skills", "agent-orchestration", "scripts"), { recursive: true });
  writeFileSync(skill, "no version\n");
  const assets = join(dir, "assets.yaml");
  writeFileSync(assets, "preferences:\n  daemon:\n    mode: on\n");
  writeFileSync(
    join(engine, "bridge.py"),
    `print('{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"checkout"}}')\n`,
  );
  // The fallback reply alone cannot tell a failed identity read from never trying one.
  const reads = join(dir, "identity-reads");
  const probe = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...rest) => {
      if (String(path).endsWith("SKILL.md")) fs.appendFileSync(${JSON.stringify(reads)}, path);
      return read(path, ...rest);
    };
    syncBuiltinESMExports();
  `;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(probe),
      "--input-type=module",
      "--eval",
      `process.argv = [process.argv[0], "main.ts", "--rpc"]; const { main } = await import(${JSON.stringify(mainUrl)}); process.exitCode = await main(undefined, true);`,
    ],
    {
      encoding: "utf8",
      input: '{"jsonrpc":"2.0","id":1,"method":"query"}',
      env: {
        PATH: process.env.PATH ?? "",
        AO_ENGINE_DIR: engine,
        AGENT_ORCHESTRATION_ASSETS: assets,
        XDG_RUNTIME_DIR: dir,
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("checkout"), result.stdout);
  assert.equal(readFileSync(reads, "utf8"), realpathSync(skill));
});

await test("native RPC identifies the launcher checkout to the daemon", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orch-id-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const engine = join(dir, "engine");
  const skills = join(dir, "skills", "agent-orchestration");
  const runtime = join(dir, "run");
  mkdirSync(engine);
  mkdirSync(join(skills, "scripts"), { recursive: true });
  mkdirSync(join(runtime, "ao"), { recursive: true, mode: 0o700 });
  writeFileSync(join(skills, "SKILL.md"), 'version: "1.2.3"\n');
  const assets = join(dir, "assets.yaml");
  writeFileSync(assets, "preferences:\n  daemon:\n    mode: on\n");
  writeFileSync(
    join(engine, "bridge.py"),
    `print('{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"fallback"}}')\n`,
  );
  let root = "";
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline < 0 || root !== "") return;
      const hello = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
      root = String(hello.engine_root);
      socket.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: hello }) + "\n");
      socket.write('{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"daemon"}}\n');
    });
  });
  server.listen(join(runtime, "ao", "d.sock"));
  await once(server, "listening");
  t.after(() => server.close());
  const source = `process.argv = [process.argv[0], "main.ts", "--rpc"]; const { main } = await import(${JSON.stringify(mainUrl)}); process.exitCode = await main(undefined, true);`;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", source], {
    env: {
      PATH: process.env.PATH ?? "",
      AO_ENGINE_DIR: engine,
      AGENT_ORCHESTRATION_ASSETS: assets,
      XDG_RUNTIME_DIR: runtime,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"query"}');
  const code: unknown = (
    await once(child, "close", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) })
  )[0];
  assert.equal(code, 0, stderr);
  assert.equal(root, engine);
  assert.ok(stdout.includes("daemon"), stdout);
});
