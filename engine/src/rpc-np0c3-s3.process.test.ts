import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";

const cli = new URL("./cli.ts", import.meta.url).pathname;
const mainUrl = new URL("./main.ts", import.meta.url).href;

function treeHash(root: string): string {
  const entries: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const sub = rel === "" ? name : `${rel}/${name}`;
      const info = statSync(full);
      if (info.isDirectory()) {
        entries.push(`D:${sub}`);
        walk(full, sub);
      } else {
        const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
        entries.push(`F:${sub}:${digest}`);
      }
    }
  };
  walk(root, "");
  return entries.join("\n");
}

function makeBox(
  t: test.TestContext,
  assetsContent = "preferences:\n  runtime:\n    durability: off\n",
) {
  const root = mkdtempSync(join(tmpdir(), "np0c3-s3-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cwd = join(root, "cwd");
  const bin = join(root, "bin");
  const runtime = join(root, "run");
  const pyTrace = join(root, "py-spawns");
  mkdirSync(join(home, ".config", "agent-orchestration"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const assets = join(home, ".config", "agent-orchestration", "assets.yaml");
  writeFileSync(assets, assetsContent);
  writeFileSync(pyTrace, "");
  writeFileSync(join(bin, "python3"), `#!/bin/sh\necho "PY:$*" >> "${pyTrace}"\nexit 99\n`, {
    mode: 0o755,
  });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: bin,
    LANG: "C.UTF-8",
    XDG_RUNTIME_DIR: runtime,
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  return {
    root,
    home,
    cwd,
    bin,
    runtime,
    assets,
    env,
    pySpawns: () => readFileSync(pyTrace, "utf8"),
  };
}

function runCliRpc(
  box: ReturnType<typeof makeBox>,
  input: string | Buffer,
  extraEnv: NodeJS.ProcessEnv = {},
) {
  const res = spawnSync(process.execPath, [cli, "--rpc"], {
    cwd: box.cwd,
    env: { ...box.env, ...extraEnv },
    input,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(res.error);
  return res;
}

function runMainNativeRpc(
  box: ReturnType<typeof makeBox>,
  input: string,
  extraEnv: NodeJS.ProcessEnv = {},
) {
  const code = `process.argv = [process.argv[0], "main.ts", "--rpc"]; const { main } = await import(${JSON.stringify(mainUrl)}); process.exitCode = await main(undefined, true);`;
  const res = spawnSync(process.execPath, ["--input-type=module", "--eval", code], {
    cwd: box.cwd,
    env: { ...box.env, ...extraEnv },
    input,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(res.error);
  return res;
}

const severityReq = (id: number | string = 1, argv: string[] = []) => ({
  jsonrpc: "2.0",
  method: "query",
  id,
  params: { command: "severity", argv },
});

const logReq = (id: number | undefined) => ({
  jsonrpc: "2.0",
  method: "mutate",
  ...(id === undefined ? {} : { id }),
  params: {
    command: "log",
    argv: ["--event", "friction", "--ref", "item-7", "--note", "np0c3 check", "--repo", "orchard"],
  },
});

function assertRefused(stdout: string, expectedId: unknown, snippet?: string) {
  const parsed = JSON.parse(stdout) as {
    jsonrpc: string;
    id: unknown;
    error?: { code: number; message: string };
  };
  assert.equal(parsed.jsonrpc, "2.0");
  assert.equal(parsed.id, expectedId);
  assert.ok(parsed.error !== undefined, stdout);
  assert.equal(parsed.error.code, -32000);
  assert.ok(parsed.error.message.includes("error:"), parsed.error.message);
  assert.ok(parsed.error.message.includes("action:"), parsed.error.message);
  if (snippet !== undefined)
    assert.ok(parsed.error.message.includes(snippet), parsed.error.message);
}

void test("engine values: hybrid runs TS without refusal, python rolls back unless blocked, unknown errors before effects", (t) => {
  const box = makeBox(t);
  const before = treeHash(box.home);

  for (const allow of [undefined, "0"]) {
    const res = runCliRpc(
      box,
      JSON.stringify(severityReq(1)),
      allow === undefined
        ? { AO_ENGINE: "hybrid" }
        : { AO_ENGINE: "hybrid", AO_ALLOW_PYTHON: allow },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(box.pySpawns(), "");
    assert.equal((JSON.parse(res.stdout) as { result: { status: number } }).result.status, 0);
  }

  writeFileSync(box.assets, "preferences:\n  runtime:\n    engine: hybrid\n");
  for (const allow of [undefined, "0"]) {
    const res = runCliRpc(
      box,
      JSON.stringify(severityReq(2)),
      allow === undefined ? {} : { AO_ALLOW_PYTHON: allow },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(box.pySpawns(), "");
    assert.equal((JSON.parse(res.stdout) as { result: { status: number } }).result.status, 0);
  }

  writeFileSync(box.assets, "preferences:\n  runtime:\n    durability: off\n");
  const pyBlocked = runCliRpc(box, JSON.stringify(severityReq(3)), {
    AO_ENGINE: "python",
    AO_ALLOW_PYTHON: "0",
  });
  assert.equal(pyBlocked.status, 1);
  assert.equal(box.pySpawns(), "");
  assertRefused(pyBlocked.stdout, 3, "AO_ENGINE=python");

  const daemonPyBlocked = runCliRpc(box, JSON.stringify(severityReq(4)), {
    AO_DAEMON_BACKEND: "python",
    AO_ALLOW_PYTHON: "0",
  });
  assert.equal(daemonPyBlocked.status, 1);
  assert.equal(box.pySpawns(), "");
  assertRefused(daemonPyBlocked.stdout, 4, "AO_DAEMON_BACKEND=python");

  const pyRollback = runCliRpc(box, JSON.stringify(severityReq(5)), { AO_ENGINE: "python" });
  assert.equal(pyRollback.status, 99);
  assert.ok(box.pySpawns().includes("PY:"));

  const pyAssetBox = makeBox(t, "preferences:\n  runtime:\n    engine: python\n");
  const pyAssetRes = runCliRpc(pyAssetBox, JSON.stringify(severityReq(6)), {
    AO_ENGINE: "ts",
    AO_ALLOW_PYTHON: "0",
  });
  assert.equal(pyAssetRes.status, 1);
  assert.equal(pyAssetBox.pySpawns(), "");
  assertRefused(pyAssetRes.stdout, 6, "preferences.runtime.engine=python");

  for (const [extra, expectedId] of [
    [{ AO_ENGINE: "bogus" }, 7],
    [{ AO_DAEMON_BACKEND: "bogus" }, 8],
  ] as const) {
    const res = runCliRpc(box, JSON.stringify(severityReq(expectedId)), extra);
    assert.equal(res.status, 1);
    assertRefused(res.stdout, expectedId, "bogus");
  }
  const badAssetsBox = makeBox(t, "preferences:\n  runtime:\n    engine: bogus\n");
  const badAssetsRes = runCliRpc(badAssetsBox, JSON.stringify(severityReq(9)));
  assert.equal(badAssetsRes.status, 1);
  assert.equal(badAssetsBox.pySpawns(), "");
  assertRefused(badAssetsRes.stdout, 9, "preferences.runtime.engine");

  const perCallBad = join(box.cwd, "bad-engine.yaml");
  writeFileSync(perCallBad, "preferences:\n  runtime:\n    engine: bogus\n");
  const perCallRes = runCliRpc(box, JSON.stringify(severityReq(10, ["--assets", perCallBad])));
  assert.equal(perCallRes.status, 1);
  assertRefused(perCallRes.stdout, 10, "preferences.runtime.engine");

  // Counterexample: deferred query under AO_ALLOW_PYTHON=0 refuses via node-rpc without Python.
  const deferredRes = runCliRpc(
    box,
    JSON.stringify({
      jsonrpc: "2.0",
      method: "query",
      id: 11,
      params: { command: "surface", argv: ["--unknown"] },
    }),
    { AO_ALLOW_PYTHON: "0" },
  );
  assert.equal(deferredRes.status, 1);
  assertRefused(deferredRes.stdout, 11, "AO_ALLOW_PYTHON=0");

  assert.equal(treeHash(box.home), before);
});

void test("native daemon-rpc refuses disabled, unavailable, unkeyed, and unparseable RPC when AO_ALLOW_PYTHON=0", (t) => {
  const box = makeBox(t, "preferences:\n  daemon:\n    mode: off\n");
  const before = treeHash(box.home);

  const disabled = runMainNativeRpc(box, JSON.stringify(severityReq(1)), { AO_ALLOW_PYTHON: "0" });
  assert.equal(disabled.status, 1);
  assert.equal(box.pySpawns(), "");
  assertRefused(disabled.stdout, 1, "scripts/orch --rpc");

  const noDaemon = runMainNativeRpc(box, JSON.stringify(severityReq(2)), {
    AO_NO_DAEMON: "1",
    AO_ALLOW_PYTHON: "0",
  });
  assert.equal(noDaemon.status, 1);
  assert.equal(box.pySpawns(), "");
  assertRefused(noDaemon.stdout, 2, "scripts/orch --rpc");

  const notice = runMainNativeRpc(
    box,
    JSON.stringify({ jsonrpc: "2.0", method: "query", params: { command: "severity" } }),
    { AO_ALLOW_PYTHON: "0" },
  );
  assert.equal(notice.status, 1);
  assert.equal(notice.stdout, "");
  assert.equal(box.pySpawns(), "");

  writeFileSync(box.assets, "preferences:\n  daemon:\n    mode: on\n");
  const unavailable = runMainNativeRpc(box, JSON.stringify(severityReq(3)), {
    AO_ALLOW_PYTHON: "0",
  });
  assert.equal(unavailable.status, 1);
  assert.equal(box.pySpawns(), "");
  assertRefused(unavailable.stdout, 3, "scripts/orch --rpc");

  const unkeyed = runMainNativeRpc(box, JSON.stringify(logReq(4)), { AO_ALLOW_PYTHON: "0" });
  assert.equal(unkeyed.status, 1);
  assert.equal(box.pySpawns(), "");
  assertRefused(unkeyed.stdout, 4, "scripts/orch --rpc");

  const badJson = runMainNativeRpc(box, "{not-json", { AO_ALLOW_PYTHON: "0" });
  assert.equal(badJson.status, 1);
  assert.equal(box.pySpawns(), "");
  assertRefused(badJson.stdout, null, "scripts/orch --rpc");

  const badEngine = runMainNativeRpc(box, JSON.stringify(severityReq(5)), { AO_ENGINE: "bogus" });
  assert.equal(badEngine.status, 1);
  assert.equal(box.pySpawns(), "");
  assertRefused(badEngine.stdout, 5, "bogus");

  assert.equal(
    treeHash(box.home),
    before.replaceAll(
      createHash("sha256").update("preferences:\n  daemon:\n    mode: off\n").digest("hex"),
      createHash("sha256").update("preferences:\n  daemon:\n    mode: on\n").digest("hex"),
    ),
  );
});

void test("native daemon-rpc keeps UDS fast path to running orchd when AO_ALLOW_PYTHON=0", async (t) => {
  const box = makeBox(t, "preferences:\n  daemon:\n    mode: on\n");
  const engine = join(box.root, "engine");
  const skills = join(box.root, "skills", "agent-orchestration");
  mkdirSync(engine);
  mkdirSync(join(skills, "scripts"), { recursive: true });
  mkdirSync(join(box.runtime, "ao"), { recursive: true, mode: 0o700 });
  writeFileSync(join(skills, "SKILL.md"), 'version: "1.2.3"\n');

  const server = createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const req = JSON.parse(line) as { id?: number };
        if (req.id === 0) {
          socket.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: req }) + "\n");
        } else {
          socket.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: { status: 0, stdout: "uds-ok\n", stderr: "" },
            }) + "\n",
          );
        }
      }
    });
  });
  server.listen(join(box.runtime, "ao", "d.sock"));
  await once(server, "listening");
  t.after(() => server.close());

  const code = `process.argv = [process.argv[0], "main.ts", "--rpc"]; const { main } = await import(${JSON.stringify(mainUrl)}); process.exitCode = await main(undefined, true);`;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", code], {
    cwd: box.cwd,
    env: { ...box.env, AO_ENGINE_DIR: engine, AO_ALLOW_PYTHON: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c: Buffer) => {
    stdout += c.toString();
  });
  child.stderr.on("data", (c: Buffer) => {
    stderr += c.toString();
  });
  child.stdin.end(JSON.stringify(severityReq(42)));
  const exitCode: unknown = (
    await once(child, "close", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) })
  )[0];
  assert.equal(exitCode, 0, `${stdout}\n${stderr}`);
  assert.equal(box.pySpawns(), "");
  assert.deepEqual(JSON.parse(stdout), {
    jsonrpc: "2.0",
    id: 42,
    result: { status: 0, stdout: "uds-ok\n", stderr: "" },
  });
});
