import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  cpSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { client, direct, isolate, query } from "../tooling/daemon-fixture.ts";
import {
  remote as localRemote,
  socketPath,
  engineId,
  scriptsId,
  engineRoot,
  engineVersion,
} from "./daemon-checkout.ts";
import { settings } from "./daemon-rpc.ts";

const { testCliEntry } = await import("../tooling/test-cli-entry.ts");

async function launchCopy(t: TestContext, edit = false, python = false) {
  const { dir, start, cli } = isolate(t);
  if (python) process.env.AO_DAEMON_BACKEND = "python";
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    idle_exit_seconds: 60\n",
  );
  const source = dir + "/engine/src/daemon.ts";
  const future = new Date(Date.now() + 60000);
  utimesSync(source, future, future);
  if (edit) {
    writeFileSync(
      cli,
      `
      import { appendFileSync, utimesSync } from "node:fs";
      appendFileSync("${source}", " ");
      utimesSync("${source}", 1, 1);
    ` + readFileSync(cli, "utf8"),
    );
  }
  assert.equal(existsSync(dir + "/skills/agent-orchestration/scripts/__pycache__"), false);
  const child = start(null);
  const message: unknown = (
    await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) })
  )[0];
  assert.ok(String(message).startsWith("listening "));
  return { dir, cli, child };
}

async function startCopy(t: TestContext, python = false) {
  const { dir, cli, child } = await launchCopy(t, false, python);
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.health" });
  const result = spawnSync(process.execPath, [cli, "--rpc"], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('"pid":' + String(child.pid)), result.stdout);
  return { dir, child, cli, input };
}

await test("a matching version in another checkout still falls back locally", async (t) => {
  await startCopy(t);
  const input = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "query",
    params: { command: "severity" },
  });
  assert.equal(await localRemote(input), undefined);
  const socket = createConnection(socketPath());
  t.after(() => {
    socket.destroy();
  });
  const hello = {
    jsonrpc: "2.0",
    id: 0,
    method: "daemon.hello",
    engine_id: engineId,
    scripts_id: scriptsId,
    engine_root: engineRoot,
    engine_version: engineVersion,
  };
  socket.write(JSON.stringify(hello) + "\n");
  const line: unknown = (await once(socket, "data"))[0];
  assert.ok(String(line).includes('"code":-32001'));
});

for (const file of ["/engine/src/cli.ts", "/skills/agent-orchestration/scripts/orch.py"]) {
  await test("editing a loaded source stops the daemon: " + file, async (t) => {
    const { dir, child } = await startCopy(t, file.endsWith(".py"));
    const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
    appendFileSync(dir + file, "\n");
    await closed;
    assert.ok(
      child.errors.includes("Source changed at " + JSON.stringify(dir + file)),
      child.errors,
    );
    assert.equal(child.exitCode, 0);
    assert.equal(existsSync(socketPath()), false);
  });
}

await test("metadata-only changes keep the daemon alive, but edits stop it", async (t) => {
  const { dir, child } = await startCopy(t, true);
  const file = dir + "/engine/bridge.py";
  const mode = lstatSync(file).mode;
  chmodSync(file, mode);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(child.exitCode, null, child.errors);
  const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
  appendFileSync(file, "\n");
  await closed;
  assert.ok(child.errors.includes("Source changed at " + JSON.stringify(file)), child.errors);
});

await test("a source modified during startup stops the listener", async (t) => {
  const { child } = await launchCopy(t, true);
  if (child.exitCode === null && child.signalCode === null)
    await once(child, "close", { signal: AbortSignal.timeout(10_000) });
  assert.equal(child.exitCode, 0);
  assert.equal(existsSync(socketPath()), false);
});

await test("a fresh checkout stays up with configured idle time and future mtimes", async (t) => {
  const { child } = await startCopy(t);
  assert.equal(child.exitCode, null);
});

await test("SIGTERM before listening waits for the worker before removing its directory", async (t) => {
  const { dir, start } = isolate(t);
  process.env.AO_DAEMON_BACKEND = "python";
  const daemon = dir + "/engine/src/daemon.ts";
  writeFileSync(
    daemon,
    readFileSync(daemon, "utf8").replace(
      "server.listen(path);",
      `
    console.log(dispatcher.child.pid);
    await new Promise((done) => process.once("SIGTERM", done));
    server.listen(path);
  `,
    ),
  );
  const marker = dir + "/worker/done";
  writeFileSync(
    dir + "/engine/bridge.py",
    `
import pathlib, sys
sys.stdin.read()
done = pathlib.Path("${marker}")
done.parent.mkdir(exist_ok=True)
done.touch()
`,
  );
  const child = start();
  const signal = AbortSignal.timeout(10000);
  const pid = Number((await once(child.stdout, "data", { signal }))[0]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const closed = once(child, "close", { signal });
  child.kill();
  await closed;
  assert.equal(child.exitCode, 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.ok(existsSync(marker));
  rmSync(dir, { recursive: true });
  assert.equal(existsSync(dir), false);
});

for (const folder of ["engine", "skills"]) {
  await test("replacing " + folder + " at the same path forces local dispatch", async (t) => {
    const { dir, cli, input, child } = await startCopy(t);
    const copy = await client(dir);
    assert.ok((await copy.remote(query(1))) !== undefined);
    const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
    renameSync(dir + "/" + folder, dir + "/previous");
    cpSync(dir + "/previous", dir + "/" + folder, { recursive: true });
    const result = spawnSync(process.execPath, [cli, "--rpc"], { input, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes('"pid":' + String(child.pid)), false);
    assert.equal(existsSync(socketPath() + ".fallbacks"), true);
    await closed;
  });
}

await test("off and kill switch never connect, auto and on fall back directly", async (t) => {
  const { dir } = isolate(t, false);
  const input = query(1);
  const expected = direct(input);
  assert.equal((await settings()).enabled, false);
  for (const mode of ["off", "auto", "on"]) {
    writeFileSync(
      dir + "/assets.yaml",
      `preferences:\n  daemon:\n    mode: ${mode}\n    idle_exit_seconds: 42\n`,
    );
    assert.deepEqual(await settings(true), {
      enabled: mode !== "off",
      idle: 42,
      capacity: 4096,
      delay: 2,
      durable: false,
    });
    for (const disable of ["1", "0"]) {
      const result = spawnSync(process.execPath, [testCliEntry(), "--rpc"], {
        env: { ...process.env, AO_NO_DAEMON: disable },
        input,
        encoding: "utf8",
      });
      assert.equal(result.stdout, expected, result.stderr);
    }
  }
  assert.equal(lstatSync(socketPath() + ".fallbacks").size, 2);
});

await test("off mode loads no daemon-only module", (t) => {
  const { dir } = isolate(t, false);
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: off\n");
  writeFileSync(
    dir + "/hooks.mjs",
    `import { registerHooks } from "node:module";
const seen = new Set();
registerHooks({ resolve(specifier, context, next) { const result = next(specifier, context); seen.add(result.url); return result; } });
process.on("exit", () => process.stderr.write(JSON.stringify([...seen].filter((url) => url === "node:http" || url.split("/").pop().startsWith("daemon-")))));
`,
  );
  const result = spawnSync(
    process.execPath,
    ["--import", dir + "/hooks.mjs", "src/cli.ts", "--rpc"],
    {
      input: query(1),
      encoding: "utf8",
    },
  );
  assert.equal(result.stdout, direct(query(1)), result.stderr);
  const loaded = JSON.parse(result.stderr) as string[];
  assert.deepEqual(
    loaded.map((url) => url.split("/").pop()),
    ["daemon-rpc.ts"],
  );
});

await test("Python creating __pycache__ during startup is harmless", async (t) => {
  const { dir, start, cli } = isolate(t);
  writeFileSync(
    cli,
    `import { mkdirSync } from "node:fs";
    mkdirSync("${dir}/skills/agent-orchestration/scripts/__pycache__");
  ` + readFileSync(cli, "utf8"),
  );
  const child = start();
  await once(child.stdout, "data");
  const { remote } = await client(dir);
  assert.equal(await remote(query(1)), direct(query(1)), child.errors);
});

await test("watch exhaustion inside a recursive callback shuts down with one repair", async (t) => {
  const { dir, start } = isolate(t);
  const daemon = dir + "/engine/src/daemon.ts";
  writeFileSync(
    daemon,
    readFileSync(daemon, "utf8").replace(
      "if (file === null",
      `if (file === "watch-limit") throw Object.assign(new Error("watch limit"), {code:"ENOSPC", syscall:"watch", path});
      if (file === null`,
    ),
  );
  const child = start();
  await once(child.stdout, "data");
  const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
  writeFileSync(dir + "/engine/src/watch-limit", "");
  await closed;
  assert.equal(child.exitCode, 0, child.errors);
  assert.equal(child.errors.trim().split("\n").length, 1);
  assert.ok(child.errors.includes("action: raise fs.inotify.max_user_watches"), child.errors);
  assert.equal(existsSync(socketPath()), false);
});

await test("other errors inside a recursive watch callback exit 1 with one repair", async (t) => {
  const { dir, start } = isolate(t);
  const denied = dir + "/engine/src/__pycache__";
  writeFileSync(
    dir + "/watch-denied.cjs",
    `const fs = require("node:fs");
const watch = fs.watch;
fs.watch = function (file, ...rest) {
  if (file === ${JSON.stringify(denied)})
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES", syscall: "watch", path: file });
  return watch.call(this, file, ...rest);
};
`,
  );
  process.env.NODE_OPTIONS = "--require=" + dir + "/watch-denied.cjs";
  const child = start();
  await once(child.stdout, "data");
  const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
  mkdirSync(denied);
  await closed;
  assert.equal(child.exitCode, 1, child.errors);
  assert.equal(child.errors.trim().split("\n").length, 1, child.errors);
  assert.ok(child.errors.includes("EACCES") && child.errors.includes("; action: "), child.errors);
  assert.equal(existsSync(socketPath()), false);
});

await test("settings survive CLI restarts and follow the next assets revision", (t) => {
  const { dir } = isolate(t, false);
  const path = dir + "/assets.yaml";
  const marker = dir + "/starts";
  writeFileSync(
    dir + "/python3",
    `#!/bin/sh
printf x >> "${marker}"
PATH="$ORIGINAL_PATH" exec python3 "$@"
`,
    { mode: 0o700 },
  );
  process.env.ORIGINAL_PATH = process.env.PATH;
  process.env.PATH = dir + ":" + (process.env.PATH ?? "");
  const run = () => {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import {settings} from "./src/daemon-rpc.ts"; console.log(JSON.stringify(await settings()))',
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as unknown;
  };
  let previous = 0;
  for (const [mode, idle] of [
    ["on", 42],
    ["auto", 43],
    ["auto", 44],
  ] as const) {
    writeFileSync(
      path,
      `preferences:\n  daemon:\n    mode: ${mode}\n    idle_exit_seconds: ${idle}\n`,
    );
    utimesSync(path, 1, 1);
    assert.deepEqual(run(), { enabled: true, idle, capacity: 4096, delay: 2, durable: false });
    const snapshot = statSync(socketPath() + ".settings").ino;
    assert.notEqual(snapshot, previous);
    assert.deepEqual(run(), { enabled: true, idle, capacity: 4096, delay: 2, durable: false });
    // A second parse would replace the snapshot with a new file.
    assert.equal(statSync(socketPath() + ".settings").ino, snapshot);
    previous = snapshot;
  }
  writeFileSync(path, "preferences:\n  daemon:\n    mode: off\n");
  assert.deepEqual(run(), { enabled: false, idle: 1800, capacity: 4096, delay: 2, durable: false });
  assert.equal(existsSync(marker), false);
});

await test("worker parses once, invalidates on edits and replacements and handles removal", async (t) => {
  const { dir, start } = isolate(t);
  process.env.AO_DAEMON_BACKEND = "python";
  const path = dir + "/assets.yaml";
  const source = dir + "/skills/agent-orchestration/scripts/orch_assets.py";
  const marker = dir + "/parses";
  writeFileSync(
    source,
    readFileSync(source, "utf8").replace(
      "assets = load_yaml(text, diagnostics=diagnostics)",
      `with open("${marker}", "a") as log:
        log.write("x")
    assets = load_yaml(text, diagnostics=diagnostics)`,
    ),
  );
  const child = start();
  await once(child.stdout, "data");
  const { remote } = await client(dir);
  for (const label of ["first", "other", "third"]) {
    const target = label === "third" ? path + ".new" : path;
    const levels = Array.from({ length: 5 }, (_, i) => `    P${i}: ${label} ${i}`).join("\n");
    writeFileSync(target, "preferences:\n  severity_scale:\n" + levels + "\n");
    utimesSync(target, 1, 1);
    if (target !== path) renameSync(target, path);
    const expected = direct(query(1));
    assert.ok(expected.includes(label));
    assert.equal(await remote(query(1)), expected);
    assert.equal(await remote(query(1)), expected);
  }
  assert.equal(readFileSync(marker, "utf8"), "xxx");
  rmSync(path);
  assert.equal(await remote(query(1)), direct(query(1)));
});

await test("reject malformed or mismatched callers without exposing their environment", async (t) => {
  const { dir, child } = await startCopy(t);
  const { interpreter } = await import("./daemon-path.ts");
  const copy = await client(dir);
  const hello = {
    jsonrpc: "2.0",
    id: 1,
    method: "daemon.hello",
    engine_id: copy.engineId,
    scripts_id: copy.scriptsId,
    engine_root: copy.engineRoot,
    engine_version: copy.engineVersion,
    python: interpreter()?.id,
    cwd: process.cwd(),
    assets: dir + "/assets.yaml",
  };

  const env = { ...process.env, PRIVATE: "redaction-marker" };
  const valid = createConnection(socketPath());
  valid.write(JSON.stringify({ ...hello, context: { env, umask: 0 } }) + "\n");
  const reply: unknown = (await once(valid, "data"))[0];
  valid.destroy();
  assert.ok(String(reply).includes('"result":'));
  for (const context of [
    { env, umask: -1 },
    { env, umask: 512 },
    { env, umask: 1.1 },
    { env, umask: "22" },
    { env: { ...env, invalid: 1 }, umask: 0 },
    { env: { ...env, "a=b": "c" }, umask: 0 },
    { env: { ...env, key: "\0" }, umask: 0 },
    { env: { ...env, key: "x".repeat(128 * 1024) }, umask: 0 },
    { env: [], umask: 0 },
    { env, umask: 0, extra: true },
  ]) {
    const socket = createConnection(socketPath());
    socket.write(JSON.stringify({ ...hello, context }) + "\n");
    const line: unknown = (await once(socket, "data"))[0];
    socket.destroy();
    assert.ok(String(line).includes('"code":-32001'));
    assert.ok(!String(line).includes(env.PRIVATE));
  }
  process.env.AGENT_ORCHESTRATION_ASSETS = dir + "/other";
  assert.equal(await copy.remote(query(1)), undefined);
  process.env.AGENT_ORCHESTRATION_ASSETS = hello.assets;
  const result = spawnSync(process.execPath, [dir + "/engine/src/cli.ts", "--rpc"], {
    cwd: dir,
    input: query(1),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(lstatSync(socketPath() + ".fallbacks").size, 1);
  assert.equal(await copy.remote(query(1)), direct(query(1)));
  assert.ok(!child.errors.includes(env.PRIVATE));
});

function startWithBackend(
  t: TestContext,
  dir: string,
  backend: "python" | "ts",
  env: NodeJS.ProcessEnv = process.env,
) {
  const cli = dir + "/engine/src/cli.ts";
  const child = Object.assign(
    spawn(process.execPath, [cli, "daemon", "--foreground"], {
      env: { ...env, AO_DAEMON_BACKEND: backend },
      stdio: ["ignore", "pipe", "pipe"],
    }),
    { errors: "" },
  );
  child.stderr.on("data", (chunk) => {
    child.errors += String(chunk);
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
      child.kill();
      await closed;
    }
  });
  return child;
}

await test("F2/F3: TS-only daemon starts and answers without Python files or python3 on PATH", async (t) => {
  const { dir } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  rmSync(dir + "/engine/bridge.py");
  rmSync(dir + "/skills/agent-orchestration/scripts", { recursive: true });
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  process.env.PATH = dir;
  const child = startWithBackend(t, dir, "ts");
  const banner = String(
    (await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) }))[0],
  );
  assert.ok(banner.startsWith("listening "), banner);
  const copy = await client(dir);
  const health = JSON.parse(
    (await copy.remote(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.health" }))) ?? "{}",
  ) as { result?: { pid?: number; worker_pid?: number } };
  assert.equal(health.result?.pid, child.pid);
  assert.equal(health.result?.worker_pid, child.pid);
  const reply = await copy.remote(query(2));
  assert.ok((reply ?? "").includes('"status":0'), String(reply));
});

await test("F2/F3: durable TS-selected daemon runs in-process without a separate Python worker", async (t) => {
  const { dir } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    durability: on\n",
  );
  const child = startWithBackend(t, dir, "ts");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const copy = await client(dir);
  const health = JSON.parse(
    (await copy.remote(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.health" }))) ?? "{}",
  ) as { result?: { pid?: number; worker_pid?: number } };
  assert.equal(health.result?.pid, child.pid);
  assert.equal(health.result?.worker_pid, child.pid);
  const reply = await copy.remote(query(2));
  assert.ok((reply ?? "").includes('"status":0'), String(reply));
});

await test("F2/F3: lazy Python fallback worker activates source freshness watching and interpreter skew checks", async (t) => {
  const { dir } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  writeFileSync(
    dir + "/engine/bridge.py",
    `import json, os, sys
for line in sys.stdin.buffer:
    _, raw = line.split(b"\\t", 1)
    req = json.loads(raw.decode("utf-8"))
    print(json.dumps({"jsonrpc": "2.0", "id": req.get("id"), "result": {"status": 0, "stdout": f"py:{os.getpid()}", "stderr": ""}}, separators=(",", ":")), flush=True)
`,
  );
  const child = startWithBackend(t, dir, "ts");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const copy = await client(dir);

  const preSocket = createConnection(socketPath());
  t.after(() => preSocket.destroy());
  const mismatchedHello = {
    jsonrpc: "2.0",
    id: 0,
    method: "daemon.hello",
    engine_id: copy.engineId,
    scripts_id: copy.scriptsId,
    engine_root: copy.engineRoot,
    engine_version: copy.engineVersion,
    python: JSON.stringify(["/synthetic/other/python3", "/synthetic/other/python3", "1:2:3:4"]),
    cwd: process.cwd(),
    assets: dir + "/assets.yaml",
    context: { env: process.env, umask: 0o022 },
  };
  const deferredReq = JSON.stringify({
    jsonrpc: "2.0",
    id: 77,
    method: "mutate",
    params: { command: "probe", argv: ["--fixture-force-python", "--idempotency-key=k-skew"] },
  });
  preSocket.write(JSON.stringify(mismatchedHello) + "\n" + query(76) + "\n" + deferredReq + "\n");
  let preBuf = "";
  const preLines: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout reading preSocket: " + preBuf)), 8000);
    preSocket.on("data", (chunk) => {
      preBuf += String(chunk);
      let nl = preBuf.indexOf("\n");
      while (nl >= 0) {
        preLines.push(preBuf.slice(0, nl));
        preBuf = preBuf.slice(nl + 1);
        if (preLines.length === 3) {
          clearTimeout(timer);
          resolve();
          return;
        }
        nl = preBuf.indexOf("\n");
      }
    });
  });
  assert.equal(preLines[0]?.includes('"result":'), true, preLines[0]);
  assert.equal(preLines[1]?.includes('"status":0'), true, preLines[1]);
  assert.equal(
    preLines[2]?.includes("-32001") === true && preLines[2].includes("VERSION_SKEW"),
    true,
    preLines[2],
  );

  const deferredReply = await copy.remote(deferredReq, undefined, 10_000);
  assert.ok((deferredReply ?? "").includes('"stdout":"py:'), String(deferredReply));
  assert.ok((deferredReply ?? "").includes('"status":0'), String(deferredReply));

  const postSocket = createConnection(socketPath());
  t.after(() => postSocket.destroy());
  postSocket.write(JSON.stringify(mismatchedHello) + "\n");
  const skew = String((await once(postSocket, "data", { signal: AbortSignal.timeout(5000) }))[0]);
  assert.ok(skew.includes("-32001") && skew.includes("VERSION_SKEW"), skew);

  const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
  const bridgeFile = dir + "/engine/bridge.py";
  appendFileSync(bridgeFile, "\n");
  await closed;
  assert.ok(child.errors.includes("Source changed at " + JSON.stringify(bridgeFile)), child.errors);
  assert.equal(child.exitCode, 0);
});

await test("R1/F2: injected ENOSPC during startup watch fails promptly and reaps the started worker", async (t) => {
  const { dir } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  const pidFile = dir + "/worker.pid";
  const doneFile = dir + "/worker.done";
  writeFileSync(
    dir + "/python3",
    `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\ncat >/dev/null\nsleep 0.25\necho done > ${JSON.stringify(doneFile)}\n`,
    { mode: 0o700 },
  );
  writeFileSync(
    dir + "/watch-enospc.cjs",
    `const fs = require("node:fs");
const orig = fs.watch;
fs.watch = function (file, ...rest) {
  if (String(file).endsWith("/bridge.py")) {
    const end = Date.now() + 3000;
    while (!fs.existsSync(${JSON.stringify(pidFile)}) && Date.now() < end) {}
    throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC", syscall: "watch", path: file });
  }
  return orig.call(this, file, ...rest);
};
`,
  );
  const env = {
    ...process.env,
    PATH: dir + ":" + (process.env.PATH ?? ""),
    NODE_OPTIONS: "--require=" + dir + "/watch-enospc.cjs",
  };
  const child = startWithBackend(t, dir, "python", env);
  t.after(() => {
    if (!existsSync(pidFile)) return;
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* Already reaped. */
      }
    }
  });
  await once(child, "exit", { signal: AbortSignal.timeout(10000) });
  assert.equal(child.exitCode, 1, child.errors);
  assert.ok(child.errors.includes("action: raise fs.inotify.max_user_watches"), child.errors);
  assert.equal(existsSync(pidFile), true, "expected synthetic worker to start before ENOSPC");
  const workerPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isSafeInteger(workerPid) && workerPid > 0);
  assert.throws(() => process.kill(workerPid, 0), { code: "ESRCH" });
  assert.equal(existsSync(doneFile), true, "expected startup failure to await worker exit");
});

await test("R1-F2: lazy onSpawnPython ENOSPC during cap-2 deferred drain stays in request lifecycle without killing daemon", async (t) => {
  const { dir } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  writeFileSync(
    dir + "/engine/bridge.py",
    `import json, sys
for line in sys.stdin.buffer:
    req = json.loads(line.split(b"\\t", 1)[1])
    print(json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": {"status": 0, "stdout": "python-recovered", "stderr": ""}}), flush=True)
`,
  );
  const injected = dir + "/watch-enospc.injected";
  writeFileSync(
    dir + "/watch-lazy-enospc.cjs",
    `const fs = require("node:fs");
const orig = fs.watch;
let failed = false;
fs.watch = function (file, ...rest) {
  if (!failed && String(file).endsWith("/bridge.py")) {
    failed = true;
    fs.writeFileSync(${JSON.stringify(injected)}, "ENOSPC");
    throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC", syscall: "watch", path: file });
  }
  return orig.call(this, file, ...rest);
};
`,
  );
  const env = {
    ...process.env,
    AO_LANE2_MAX_WORKERS: "2",
    AO_LANE2_TIMEOUT_MS: "20000",
    NODE_OPTIONS: "--unhandled-rejections=strict --require=" + dir + "/watch-lazy-enospc.cjs",
  };
  const child = startWithBackend(t, dir, "ts", env);
  t.after(() => {
    assert.equal(child.errors.includes("UnhandledPromiseRejection"), false, child.errors);
    assert.equal(child.errors.includes("Daemon failed:"), false, child.errors);
  });
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const copy = await client(dir);
  const remote = (req: string) => copy.remote(req, undefined, 25_000);
  const probe = (id: number) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "mutate",
      params: { command: "probe", argv: [`--idempotency-key=k-lazy-enospc-${id}`] },
    });
  const reply = await remote(probe(81));
  assert.ok(reply !== undefined, child.errors === "" ? "expected an RPC reply" : child.errors);
  assert.deepEqual(JSON.parse(reply), {
    jsonrpc: "2.0",
    id: 81,
    error: { code: -32000, message: "Lane 2 worker exited" },
  });
  assert.ok(existsSync(injected), "expected the lazy bridge watch to fail with ENOSPC");

  const health = async (id: number) => {
    const raw = await remote(JSON.stringify({ jsonrpc: "2.0", id, method: "daemon.health" }));
    return (JSON.parse(raw ?? "{}") as { result?: { pid: number; lane2_workers: number } }).result;
  };
  const afterFailure = await health(820);
  assert.equal(afterFailure?.pid, child.pid);
  assert.equal(afterFailure?.lane2_workers, 1);
  assert.ok(((await remote(query(82))) ?? "").includes('"status":0'));
  const recovered = await remote(probe(83));
  assert.ok(
    recovered !== undefined,
    child.errors === "" ? "expected a recovery RPC reply" : child.errors,
  );
  assert.deepEqual(JSON.parse(recovered), {
    jsonrpc: "2.0",
    id: 83,
    result: { status: 0, stdout: "python-recovered", stderr: "" },
  });
  const afterRecovery = await health(830);
  assert.equal(afterRecovery?.pid, child.pid);
  assert.equal(afterRecovery?.lane2_workers, 2);
});

await test("R1: editing a child of a symlinked scripts/ directory stops a Python daemon", async (t) => {
  const { dir, start } = isolate(t);
  process.env.AO_DAEMON_BACKEND = "python";
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    idle_exit_seconds: 60\n",
  );
  const scriptsLink = dir + "/skills/agent-orchestration/scripts";
  mkdirSync(dir + "/external");
  const realScripts = dir + "/external/real-scripts";
  renameSync(scriptsLink, realScripts);
  symlinkSync(realScripts, scriptsLink);
  const child = start(null);
  const banner = String(
    (await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) }))[0],
  );
  assert.ok(banner.startsWith("listening "), banner);
  const copy = await client(dir);
  const health = JSON.parse(
    (await copy.remote(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.health" }))) ?? "{}",
  ) as { result?: { pid?: number; worker_alive?: boolean } };
  assert.equal(health.result?.pid, child.pid);
  assert.equal(health.result?.worker_alive, true);
  const target = scriptsLink + "/orch.py";
  chmodSync(target, lstatSync(target).mode);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(child.exitCode, null, child.errors);
  const closed = once(child, "close", { signal: AbortSignal.timeout(10_000) });
  appendFileSync(target, "\n");
  await closed;
  assert.ok(child.errors.includes("Source changed at " + JSON.stringify(target)), child.errors);
  assert.equal(child.exitCode, 0);
  assert.equal(existsSync(socketPath()), false);
});

await test("R1: lazy Python fallback watches children of a symlinked scripts/ directory", async (t) => {
  const { dir } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  writeFileSync(
    dir + "/engine/bridge.py",
    `import json, os, sys
for line in sys.stdin.buffer:
    _, raw = line.split(b"\\t", 1)
    req = json.loads(raw.decode("utf-8"))
    print(json.dumps({"jsonrpc": "2.0", "id": req.get("id"), "result": {"status": 0, "stdout": f"py:{os.getpid()}", "stderr": ""}}, separators=(",", ":")), flush=True)
`,
  );
  const scriptsLink = dir + "/skills/agent-orchestration/scripts";
  mkdirSync(dir + "/external");
  const realScripts = dir + "/external/real-scripts";
  renameSync(scriptsLink, realScripts);
  symlinkSync(realScripts, scriptsLink);
  const child = startWithBackend(t, dir, "ts");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) });
  const copy = await client(dir);
  const deferredReq = JSON.stringify({
    jsonrpc: "2.0",
    id: 91,
    method: "mutate",
    params: { command: "probe", argv: ["--fixture-force-python", "--idempotency-key=k-sym-lazy"] },
  });
  const reply = await copy.remote(deferredReq, undefined, 10_000);
  assert.ok((reply ?? "").includes('"stdout":"py:'), String(reply));
  const target = scriptsLink + "/orch.py";
  const closed = once(child, "close", { signal: AbortSignal.timeout(10_000) });
  appendFileSync(target, "\n");
  await closed;
  assert.ok(child.errors.includes("Source changed at " + JSON.stringify(target)), child.errors);
  assert.equal(child.exitCode, 0);
});

await test("R1-r2: symlinked scripts/ detects nested edits, survives ./.. and dangling links, and rejects cycles", async (t) => {
  const { dir, start } = isolate(t);
  process.env.AO_DAEMON_BACKEND = "python";
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    idle_exit_seconds: 60\n",
  );
  const scriptsLink = dir + "/skills/agent-orchestration/scripts";
  mkdirSync(dir + "/external");
  const realScripts = dir + "/external/real-scripts";
  renameSync(scriptsLink, realScripts);
  symlinkSync(realScripts, scriptsLink);
  mkdirSync(realScripts + "/nested");
  writeFileSync(realScripts + "/nested/helper.py", "# helper\n");
  symlinkSync(".", realScripts + "/self-link");
  symlinkSync("..", realScripts + "/parent-link");
  symlinkSync("does-not-exist.py", realScripts + "/dangling-link");
  const child = start(null);
  const banner = String(
    (await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) }))[0],
  );
  assert.ok(banner.startsWith("listening "), banner);
  const nestedTarget = scriptsLink + "/nested/helper.py";
  const closed = once(child, "close", { signal: AbortSignal.timeout(10_000) });
  appendFileSync(nestedTarget, "\n");
  await closed;
  assert.ok(
    child.errors.includes("Source changed at " + JSON.stringify(nestedTarget)),
    child.errors,
  );
  assert.equal(child.exitCode, 0);

  // Self-cycle inside scripts/ fails startup with an actionable ELOOP naming the cycle path.
  const loopPath = realScripts + "/cycle-link";
  symlinkSync("cycle-link", loopPath);
  const cycleRun = spawnSync(
    process.execPath,
    [dir + "/engine/src/cli.ts", "daemon", "--foreground"],
    {
      env: { ...process.env, AO_DAEMON_BACKEND: "python" },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.equal(cycleRun.status, 1, cycleRun.stderr);
  assert.ok(
    cycleRun.stderr.includes("Symlink cycle at ") &&
      cycleRun.stderr.includes("cycle-link") &&
      cycleRun.stderr.includes("action:"),
    cycleRun.stderr,
  );
});

await test("R1-r2: rotating an intermediate symlink to scripts/ stops a Python daemon", async (t) => {
  const { dir, start } = isolate(t);
  process.env.AO_DAEMON_BACKEND = "python";
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    idle_exit_seconds: 60\n",
  );
  const scriptsLink = dir + "/skills/agent-orchestration/scripts";
  mkdirSync(dir + "/rel");
  const scriptsA = dir + "/rel/scripts-a";
  const scriptsB = dir + "/rel/scripts-b";
  renameSync(scriptsLink, scriptsA);
  cpSync(scriptsA, scriptsB, { recursive: true });
  const curScripts = dir + "/rel/current-scripts";
  symlinkSync(scriptsA, curScripts);
  symlinkSync(curScripts, scriptsLink);
  const child = start(null);
  const banner = String(
    (await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) }))[0],
  );
  assert.ok(banner.startsWith("listening "), banner);
  const closed = once(child, "close", { signal: AbortSignal.timeout(10_000) });
  symlinkSync(scriptsB, curScripts + ".next");
  renameSync(curScripts + ".next", curScripts);
  await closed;
  assert.equal(child.exitCode, 0, child.errors);
  assert.ok(
    child.errors.includes("Source changed at " + JSON.stringify(scriptsLink)),
    child.errors,
  );
  assert.equal(existsSync(scriptsA + "/orch.py"), true);
});

await test("R2-r2: nameless fs.watch event (file === null) stops the daemon", async (t) => {
  const { dir, start } = isolate(t);
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    idle_exit_seconds: 60\n",
  );
  const trigger = dir + "/emit-null";
  writeFileSync(
    dir + "/watch-null.cjs",
    `const fs = require("node:fs");
const orig = fs.watch;
fs.watch = function (file, opts, listener) {
  const cb = typeof opts === "function" ? opts : listener;
  const watcher = orig.call(this, file, opts, listener);
  if (String(file).endsWith("/engine/src") && typeof cb === "function") {
    const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(trigger)})) {
        clearInterval(timer);
        cb("rename", null);
      }
    }, 25);
    timer.unref();
  }
  return watcher;
};
`,
  );
  process.env.NODE_OPTIONS = "--require=" + dir + "/watch-null.cjs";
  const child = start(null);
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) });
  const closed = once(child, "close", { signal: AbortSignal.timeout(10_000) });
  writeFileSync(trigger, "go");
  await closed;
  assert.equal(child.exitCode, 0, child.errors);
  assert.ok(
    child.errors.includes("Source changed at " + JSON.stringify(dir + "/engine/src")),
    child.errors,
  );
});
