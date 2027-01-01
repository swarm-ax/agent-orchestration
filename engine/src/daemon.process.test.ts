import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import process from "node:process";
import test from "node:test";

import fc from "fast-check";

import { client, direct, isolate, mutation, query } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS, spawn, spawnSync } from "../tooling/process-timeout.fixture.ts";
import {
  remote as localRemote,
  runtimePath,
  socketPath,
  engineId,
  scriptsId,
  engineRoot,
  engineVersion,
} from "./daemon-checkout.ts";

await test("dispatcher corpus and concurrent query streams are byte identical", async (t) => {
  const { dir, start, cli } = isolate(t);
  const copy = await client(dir);
  const { remote } = copy;
  const child = start();
  await once(child.stdout, "data");
  assert.equal(lstatSync(socketPath()).mode & 0o777, 0o600);
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  const health = spawnSync(process.execPath, [cli, "--rpc"], {
    input: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "daemon.health" }),
    encoding: "utf8",
  });
  assert.equal(health.status, 0, health.stderr);
  assert.ok(health.stdout.includes('"pid":' + String(child.pid)), health.stdout);
  const wire = JSON.parse(readFileSync("contracts/wire-v1.json", "utf8")) as {
    rpc: { encoder_only?: boolean; request: unknown }[];
  };
  for (const item of wire.rpc) {
    if (item.encoder_only === true) continue;
    const raw = JSON.stringify(item.request);
    assert.equal(await remote(raw), direct(raw));
  }
  const history = (id: number) =>
    JSON.stringify({
      jsonrpc: "2.0",
      method: "query",
      id,
      params: { command: "history", argv: ["--ledger", dir + "/empty.jsonl"] },
    });
  const severityReply = direct(query(0));
  const historyReply = direct(history(0));
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 1, max: 9999 }), { minLength: 1, maxLength: 32 }),
      async (ids) => {
        const replies = await Promise.all(
          ids.map((id) => remote(id % 2 === 0 ? query(id) : history(id))),
        );
        assert.deepEqual(
          replies,
          ids.map((id) =>
            (id % 2 === 0 ? severityReply : historyReply).replace('"id":0', '"id":' + id),
          ),
        );
      },
    ),
    { numRuns: 15, examples: [[Array.from({ length: 32 }, (_, i) => i + 1)]] },
  );
  const socket = createConnection(socketPath());
  socket.write(
    JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "daemon.hello",
      engine_version: copy.engineVersion + "x",
      engine_id: copy.engineId,
      scripts_id: copy.scriptsId,
      engine_root: copy.engineRoot,
    }) + "\n",
  );
  const line: unknown = (await once(socket, "data"))[0];
  assert.ok(String(line).includes('"code":-32001'));
  socket.destroy();
});

await test("a stale socket is reclaimed by exactly one contender until idle", async (t) => {
  const { dir, start } = isolate(t);
  const { remote } = await client(dir);
  const stale = start();
  await once(stale.stdout, "data");
  assert.ok((await remote(query(1))) !== undefined);
  stale.kill("SIGKILL");
  await once(stale, "exit");
  assert.ok(lstatSync(socketPath()).isSocket());
  assert.equal(await remote(query(1)), undefined);
  const contenders = [start("1"), start("1")];
  const outputs = await Promise.all(
    contenders.map(async (child) => {
      let data = "";
      child.stdout.on("data", (chunk) => {
        data += String(chunk);
      });
      const code: unknown = (await once(child, "close"))[0];
      assert.equal(code, 0);
      return data;
    }),
  );
  assert.equal(outputs.filter(Boolean).length, 1);
  assert.equal(
    contenders.filter((child) => child.errors.includes("daemon already running; action:")).length,
    1,
  );
});

await test("transport errors count once and never wait indefinitely", async (t) => {
  isolate(t, false);
  for (const code of ["EPERM", "EACCES", "ENOENT", "ECONNRESET", "ECONNREFUSED"]) {
    assert.equal(
      await localRemote(query(1), () => {
        throw Object.assign(new Error(code), { code });
      }),
      undefined,
    );
  }
  const path = socketPath();
  const server = createServer();
  server.listen(path);
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
  server.once("connection", (socket) => socket.end());
  assert.equal(await localRemote(query(1)), undefined);
  server.once("connection", (socket) => socket.resume());
  assert.equal(await localRemote(query(1), createConnection, 50), undefined);
  server.once("connection", (socket) =>
    socket.end('{"jsonrpc":"2.0","id":0,"error":{"code":-32001,"message":"VERSION_SKEW"}}\n'),
  );
  assert.equal(await localRemote(query(1)), undefined);
  assert.equal(lstatSync(path + ".fallbacks").size, 8);
});

await test("both endpoints refuse insecure paths", async (t) => {
  const { dir } = isolate(t, false);
  symlinkSync(dir, dir + "/ao");
  assert.throws(socketPath);
  assert.equal(await localRemote(query(2)), undefined);
  rmSync(dir + "/ao");
  socketPath();
  chmodSync(dir + "/ao", 0o755);
  assert.throws(socketPath);
  process.env.XDG_RUNTIME_DIR = dir + "/" + "é".repeat(50);
  assert.throws(socketPath);
});

await test("direct retry of a daemon mutation preserves the receipt and ledger bytes", async (t) => {
  const { dir, start } = isolate(t);
  const { remote } = await client(dir);
  const child = start();
  await once(child.stdout, "data");
  const ledger = dir + "/ledger.jsonl";
  const raw = mutation(ledger);
  const reply = await remote(raw);
  const committed = readFileSync(ledger);
  assert.equal(direct(raw), reply);
  assert.deepEqual(readFileSync(ledger), committed);
});

await test("the worker uses each caller’s state and creation permissions", async (t) => {
  const { dir, start, cli } = isolate(t);
  const copy = await client(dir);
  const { remote } = copy;
  process.env.AO_HOST_ID = "daemon-host";
  process.env.TZ = "UTC0";
  const original = process.umask(0o022);
  t.after(() => {
    process.umask(original);
  });
  const child = start();
  await once(child.stdout, "data");
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  for (const key of ["_", "SHLVL", "OLDPWD", "PWD"]) process.env[key] = "changed";
  assert.equal(await remote(query(5)), direct(query(5)));
  for (const key of ["AO_HOST_ID", "T3CODE_THREAD_ID", "CODEX_THREAD_ID", "XDG_STATE_HOME"]) {
    const env = process.env;
    process.env = { ...env, [key]: dir + "/client" };
    assert.equal(await remote(query(5)), direct(query(5)));
    process.env = env;
  }
  process.umask(0o077);
  assert.equal(await remote(query(5)), direct(query(5)));
  process.env.AO_HOST_ID = "client-host";
  process.env.XDG_STATE_HOME = dir + "/state";
  process.env.TZ = "XXX-14";
  const ledger = dir + "/client.jsonl";
  const input = mutation(ledger);
  const result = spawnSync(process.execPath, [cli, "--rpc"], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, direct(input));
  assert.equal(existsSync(socketPath() + ".fallbacks"), false);
  const row = JSON.parse(readFileSync(ledger, "utf8")) as { host_id: string; ts: string };
  assert.equal(row.host_id, "client-host");
  assert.ok(row.ts.endsWith("+14:00"), row.ts);
  assert.equal(lstatSync(ledger).mode & 0o077, 0);
  const restored = dir + "/restored.jsonl";
  const socket = createConnection(socketPath());
  const request = JSON.parse(mutation(restored).replace("test-write", "restored-write")) as object;
  socket.write(
    JSON.stringify({
      ...request,
      engine_version: copy.engineVersion,
      engine_id: copy.engineId,
      scripts_id: copy.scriptsId,
      engine_root: copy.engineRoot,
    }) + "\n",
  );
  await once(socket, "data");
  socket.destroy();
  const restoredRow = JSON.parse(readFileSync(restored, "utf8")) as { host_id: string; ts: string };
  assert.equal(restoredRow.host_id, "daemon-host");
  assert.ok(restoredRow.ts.endsWith("+00:00"), restoredRow.ts);
  assert.equal(lstatSync(restored).mode & 0o077, 0o044);
});

await test("another interpreter or startup-only variable runs the caller locally", async (t) => {
  const { dir, start, cli } = isolate(t);
  const child = start();
  await once(child.stdout, "data");
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  const python = spawnSync(
    "python3",
    ["-I", "-c", "import os, sys; print(os.path.realpath(sys.executable))"],
    { encoding: "utf8" },
  ).stdout.trim();
  mkdirSync(dir + "/venv");
  symlinkSync(python, dir + "/venv/python3");
  const counter = socketPath() + ".fallbacks";
  const expected = direct(query(1));
  for (const [index, env] of [
    process.env,
    { ...process.env, PATH: dir + "/venv:" + (process.env.PATH ?? "") },
    { ...process.env, LC_ALL: process.env.LC_ALL === "C" ? "C.UTF-8" : "C" },
    { ...process.env, PYTHONTZPATH: dir },
  ].entries()) {
    const result = spawnSync(process.execPath, [cli, "--rpc"], {
      env,
      input: query(1),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
    assert.equal(existsSync(counter) ? lstatSync(counter).size : 0, index);
  }
});

await test("a caller with another python3 never gets VERSION_SKEW from a default daemon", async (t) => {
  // The checkout itself: select reads references/, which the copy leaves out.
  const { dir, start, cli } = isolate(t, false);
  writeFileSync(
    dir + "/assets.yaml",
    `preferences:
  daemon:
    mode: on
  runtime:
    slice_overrides:
      usage: python
      select: python
      decide: python
      worktrees: python
      board: python
`,
  );
  const python = spawnSync(
    "python3",
    ["-I", "-c", "import os, sys; print(os.path.realpath(sys.executable))"],
    { encoding: "utf8" },
  ).stdout.trim();
  mkdirSync(dir + "/venv");
  symlinkSync(python, dir + "/venv/python3");
  const child = start();
  await once(child.stdout, "data");
  const own = process.env;
  const venv = { ...own, PATH: dir + "/venv:" + (own.PATH ?? "") };
  const counter = socketPath() + ".fallbacks";
  const fallbacks = () => (existsSync(counter) ? lstatSync(counter).size : 0);
  const run = (args: string[], input: string, env: NodeJS.ProcessEnv) => {
    const done = spawnSync(process.execPath, [cli, ...args], { env, input, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout;
  };
  const rpc = (method: string, command: string, argv: string[]) =>
    JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { command, argv } });
  const select = "--available codex --complexity standard --risk low --idempotency-key=k1".split(
    " ",
  );
  const decide = "missing-plan 1 yes --idempotency-key=k2".split(" ");
  const calls: [string, NodeJS.ProcessEnv][] = [
    [query(1), { ...venv, AO_ENGINE: "python" }],
    [rpc("query", "usage", ["--help"]), venv],
    [rpc("mutate", "select", select), venv],
    [rpc("mutate", "decide", decide), venv],
    [rpc("query", "worktrees", ["--help"]), venv],
  ];
  const board = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "orch_query",
      arguments: { op: "board" },
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
    },
  });
  // The same caller must see the same thing before and after another one starts a Python worker.
  for (const warm of [false, true]) {
    if (warm) {
      const before = fallbacks();
      run(["--rpc"], rpc("query", "usage", ["--help"]), own);
      assert.equal(fallbacks(), before, "this caller shares the daemon's python3");
    }
    for (const [input, env] of calls) {
      const before = fallbacks();
      const reply = run(["--rpc"], input, env);
      assert.ok(reply.includes('"result"'), `warm=${warm} ${input}: ${reply}`);
      assert.equal(fallbacks(), before + 1, input);
      // A keyed call replays its stored reply here, so this also shows that it ran once.
      assert.equal(reply, run(["--rpc"], input, { ...env, AO_NO_DAEMON: "1" }), input);
    }
    const reply = run(["mcp"], board + "\n", venv);
    assert.ok(reply.includes('"isError":false'), `warm=${warm}: ${reply}`);
  }
});

/** Daemon mode on, and `policy` pinned to Python: an unkeyed MCP mutation, which skips the lanes. */
const pinned =
  "preferences:\n  daemon:\n    mode: on\n  runtime:\n    slice_overrides:\n      policy: python\n";

/** The daemon's HTTP route, which has no caller identity to compare. */
async function post(headers: Record<string, string>, body: string) {
  const { http_url, token } = JSON.parse(readFileSync(runtimePath(socketPath()), "utf8")) as {
    http_url: string;
    token: string;
  };
  const fixed = { "Content-Type": "application/json", Authorization: "Bearer " + token };
  const reply = await fetch(http_url, { method: "POST", headers: { ...fixed, ...headers }, body });
  return reply.text();
}

function mcpCall(op: string) {
  const version = "2026-07-28";
  const _meta = { "io.modelcontextprotocol/protocolVersion": version };
  const params = { name: "orch_query", arguments: { op }, _meta };
  const headers = {
    "Mcp-Method": "tools/call",
    "Mcp-Name": "orch_query",
    "MCP-Protocol-Version": version,
  };
  return post(headers, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }));
}

/** A bridge that answers with its process ID and the python3 path that started it. */
const whoami = `import json, os, sys
serve = "--serve" in sys.argv
for line in sys.stdin:
    req = json.loads(line.rstrip().split("\\t")[-1])
    out = "%d %s" % (os.getpid(), sys.executable)
    print(json.dumps(dict(jsonrpc="2.0", id=req["id"], result=dict(status=0, stdout=out, stderr=""))), flush=True)
    if not serve: break
`;

function realPython(): string {
  const find = "import os, sys; print(os.path.realpath(sys.executable))";
  return spawnSync("python3", ["-I", "-c", find], { encoding: "utf8" }).stdout.trim();
}

async function waitForExit(pid: number) {
  for (let tries = 0; tries < 200; tries++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("process " + pid + " is still alive");
}

async function withoutPython(t: test.TestContext) {
  const { dir, start, cli } = isolate(t);
  writeFileSync(dir + "/assets.yaml", pinned);
  mkdirSync(dir + "/empty");
  const own = process.env;
  const none = { ...own, PATH: dir + "/empty" };
  process.env = none;
  const child = start("60", "0");
  await once(child.stdout, "data");
  process.env = own;
  const counter = socketPath() + ".fallbacks";
  const fallbacks = () => (existsSync(counter) ? lstatSync(counter).size : 0);
  const run = (input: string, env: NodeJS.ProcessEnv) => {
    const done = spawnSync(process.execPath, [cli, "--rpc"], { env, input, encoding: "utf8" });
    return { status: done.status, stdout: done.stdout };
  };
  const params = { command: "usage", argv: ["--help"] };
  const deferred = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params });
  return { dir, child, own, none, fallbacks, run, deferred };
}

await test("a default daemon without python3 serves callers without one and refuses the others", async (t) => {
  const { dir, child, own, none, fallbacks, run, deferred } = await withoutPython(t);
  const local = run(query(1), { ...none, AO_NO_DAEMON: "1" });
  assert.equal(local.status, 0);
  assert.deepEqual(run(query(1), none), local);
  const health = run(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.health" }), none);
  assert.ok(health.stdout.includes('"pid":' + String(child.pid)), health.stdout);
  // A call that defers gets the same answer as from AO_DAEMON_BACKEND=ts.
  assert.ok(run(deferred, none).stdout.includes("Python unavailable for deferred RPC"));
  assert.equal(fallbacks(), 0);
  assert.deepEqual(run(query(1), own), run(query(1), { ...own, AO_NO_DAEMON: "1" }));
  assert.equal(fallbacks(), 1);
  // An unset, empty or relative PATH says nothing about python3, so it never counts as a match.
  const paths = [undefined, "", "bin", dir + "/empty:", dir + "/empty/.."];
  for (const [index, PATH] of paths.entries()) {
    run(query(1), { ...own, PATH });
    assert.equal(fallbacks(), index + 2, String(PATH));
  }
});

await test("a PATH entry that cannot be checked never counts as having no python3", async (t) => {
  const { dir, own, fallbacks, run, deferred } = await withoutPython(t);
  for (const name of ["locked", "nonexec", "dirpy/python3", "looppy"])
    mkdirSync(dir + "/" + name, { recursive: true });
  for (const name of ["locked", "nonexec"])
    writeFileSync(dir + "/" + name + "/python3", "#!/bin/sh\n", { mode: 0o644 });
  writeFileSync(dir + "/afile", "");
  symlinkSync("loopdir", dir + "/loopdir");
  symlinkSync("python3", dir + "/looppy/python3");
  chmodSync(dir + "/locked", 0);
  // The last caller has a python3 behind the entry it cannot read, as execvp finds it.
  const broken = ["locked", "nonexec", "afile", "loopdir", "looppy", "dirpy"];
  const paths = [...broken.map((name) => dir + "/" + name), dir + "/locked:" + (own.PATH ?? "")];
  try {
    for (const [index, PATH] of paths.entries()) {
      const env = { ...own, PATH };
      const local = run(deferred, { ...env, AO_NO_DAEMON: "1" });
      assert.equal(local.status, index < broken.length ? 1 : 0, PATH);
      assert.deepEqual(run(deferred, env), local, PATH);
      assert.equal(fallbacks(), index + 1, PATH);
    }
  } finally {
    chmodSync(dir + "/locked", 0o700);
  }
});

await test("a default daemon that started without python3 never starts one installed later", async (t) => {
  const { dir, own, none, fallbacks, run, deferred } = await withoutPython(t);
  const unavailable = run(deferred, none);
  const refused = "Python unavailable for deferred RPC";
  assert.ok(unavailable.stdout.includes(refused));
  symlinkSync(realPython(), dir + "/empty/python3");
  mkdirSync(dir + "/still-empty");
  const caller = { ...own, PATH: dir + "/still-empty" };
  assert.deepEqual(run(deferred, caller), unavailable);
  const slow = deferred.replace("usage", "worktrees");
  assert.ok(run(slow, caller).stdout.includes(refused));
  assert.equal(fallbacks(), 0);
  // board is a query and goes through the lanes; policy is an unkeyed mutation and does not.
  for (const op of ["board", "policy"]) {
    const reply = await mcpCall(op);
    assert.ok(reply.includes(refused), op + reply);
  }
  // The caller that now finds it runs it locally.
  assert.deepEqual(run(deferred, none), run(deferred, { ...none, AO_NO_DAEMON: "1" }));
  assert.equal(fallbacks(), 1);
});

for (const backend of ["ts", "python"]) {
  await test("a new Python worker is the python3 recorded at startup: " + backend, async (t) => {
    const { dir, start } = isolate(t);
    writeFileSync(dir + "/assets.yaml", pinned);
    writeFileSync(dir + "/engine/bridge.py", whoami);
    mkdirSync(dir + "/first");
    const own = process.env;
    process.env = { ...own, PATH: dir + "/first:" + (own.PATH ?? "") };
    if (backend === "python") process.env.AO_DAEMON_BACKEND = backend;
    const child = start("60", "0");
    await once(child.stdout, "data");
    process.env = own;
    const { remote } = await client(dir);
    const ask = async (command: string) => {
      const params = { command, argv: ["--help"] };
      const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params });
      const reply = JSON.parse((await remote(raw)) ?? "{}") as { result?: { stdout: string } };
      const [pid, path] = (reply.result?.stdout ?? "").split(" ");
      return { pid: Number(pid), path };
    };
    // The fast lane has its own worker only on TypeScript; the Python primary is never restarted.
    const lanes = backend === "ts" ? ["usage", "worktrees"] : ["worktrees"];
    const before = new Map<string, Awaited<ReturnType<typeof ask>>>();
    for (const lane of lanes) before.set(lane, await ask(lane));
    symlinkSync(realPython(), dir + "/first/python3");
    for (const [lane, old] of before) {
      assert.ok(old.pid > 0, lane);
      process.kill(old.pid, "SIGKILL");
      await waitForExit(old.pid);
      const next = await ask(lane);
      assert.ok(next.pid > 0 && next.pid !== old.pid, lane);
      assert.equal(next.path, old.path, lane);
    }
    const policy = await mcpCall("policy");
    assert.ok(policy.includes(String(before.get("worktrees")?.path)), policy);
    assert.ok(!policy.includes(dir + "/first"), policy);
  });

  await test("a python3 replaced after startup never runs in the daemon: " + backend, async (t) => {
    const { dir, start, cli } = isolate(t);
    writeFileSync(dir + "/assets.yaml", pinned);
    mkdirSync(dir + "/venv");
    symlinkSync(realPython(), dir + "/venv/python3");
    process.env.PATH = dir + "/venv:" + (process.env.PATH ?? "");
    if (backend === "python") process.env.AO_DAEMON_BACKEND = backend;
    const child = start("60", "0");
    await once(child.stdout, "data");
    delete process.env.AO_DAEMON_BACKEND;
    const params = { command: "worktrees", argv: ["--help"] };
    const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params });
    const run = () =>
      spawnSync(process.execPath, [cli, "--rpc"], { input, encoding: "utf8" }).stdout;
    const counter = socketPath() + ".fallbacks";
    assert.ok(run().includes("usage: "));
    assert.equal(existsSync(counter), false);
    // The replacement logs its parent: only this caller's own process may start it.
    const local = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { status: 0, stdout: "REPLACED", stderr: "" },
    });
    writeFileSync(
      dir + "/next",
      `#!/bin/sh\necho $PPID >> '${dir}/parents'\ncat >/dev/null\nprintf '%s\\n' '${local}'\n`,
      { mode: 0o700 },
    );
    renameSync(dir + "/next", dir + "/venv/python3");
    assert.ok(run().includes("REPLACED"));
    assert.equal(lstatSync(counter).size, 1);
    const refused = "Python unavailable for deferred RPC";
    const slow = await post({ "X-Orch-Client-Version": engineVersion }, input);
    assert.ok(slow.includes(refused), slow);
    const policy = await mcpCall("policy");
    assert.ok(policy.includes(refused), policy);
    // A Python daemon still answers this from its primary, which started before the change.
    const board = await mcpCall("board");
    assert.equal(board.includes(refused), backend === "ts", board);
    const parents = readFileSync(dir + "/parents", "utf8")
      .trim()
      .split("\n");
    assert.ok(!parents.includes(String(child.pid)), parents.join());
  });
}

await test("relative PATH entries and .. through a symlink run the caller locally", async (t) => {
  const { dir, start, cli } = isolate(t);
  const expected = direct(query(1));
  const cwd = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(cwd));
  const child = start();
  await once(child.stdout, "data");
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  mkdirSync(dir + "/bin/child", { recursive: true });
  mkdirSync(dir + "/real");
  symlinkSync(dir + "/bin/child", dir + "/real/link");
  const result = { status: 0, stdout: "CALLER PATH python3\n", stderr: "" };
  const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result });
  for (const path of [dir + "/bin/python3", dir + "/python3"])
    writeFileSync(path, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${reply}'\n`, { mode: 0o700 });
  const counter = socketPath() + ".fallbacks";
  const run = (env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, [cli, "--rpc"], { env, input: query(1), encoding: "utf8" });
  assert.equal(run(process.env).stdout, expected);
  assert.equal(existsSync(counter), false);
  for (const [index, entry] of [dir + "/real/link/..", "bin", "./bin", ""].entries()) {
    // The call needs Python, and no earlier call started a Python worker.
    const PATH = entry + ":" + (process.env.PATH ?? "");
    const env = { ...process.env, PATH, AO_ENGINE: "python" };
    const local = run({ ...env, AO_NO_DAEMON: "1" });
    assert.ok(local.stdout.includes("CALLER PATH python3"), entry + local.stdout + local.stderr);
    assert.equal(run(env).stdout, local.stdout, entry);
    assert.equal(lstatSync(counter).size, index + 1, entry);
  }
});

await test("EOF during a reply retries the original keyed CLI request locally", async (t) => {
  const { dir } = isolate(t, false);
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  const ledger = dir + "/ledger.jsonl";
  const input = mutation(ledger);
  const expected = direct(input);
  const committed = readFileSync(ledger);
  const server = createServer((socket) => {
    socket.once("data", () => {
      const hello = {
        jsonrpc: "2.0",
        id: 0,
        result: {
          engine_version: engineVersion,
          engine_id: engineId,
          scripts_id: scriptsId,
          engine_root: engineRoot,
        },
      };
      socket.end(JSON.stringify(hello) + "\n" + expected.slice(0, -5));
    });
  });
  server.listen(socketPath());
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
  const child = spawn(process.execPath, ["src/cli.ts", "--rpc"]);
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stdin.end(input);
  await once(child, "close");
  assert.equal(child.exitCode, 0, output);
  assert.equal(output, expected);
  assert.deepEqual(readFileSync(ledger), committed);
  assert.equal(lstatSync(socketPath() + ".fallbacks").size, 1);
});

await test("health identifies the worker and its death removes the socket", async (t) => {
  const { dir, start } = isolate(t);
  process.env.AO_DAEMON_BACKEND = "python";
  const { remote } = await client(dir);
  const child = start();
  await once(child.stdout, "data");
  const health = await remote(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "daemon.health" }));
  assert.ok(health !== undefined);
  const { result } = JSON.parse(health) as {
    result: { worker_alive: boolean; worker_pid: number; pid: number };
  };
  assert.equal(result.pid, child.pid);
  assert.equal(result.worker_alive, true);
  const closed = once(child, "close");
  process.kill(result.worker_pid, "SIGKILL");
  await closed;
  assert.equal(existsSync(socketPath()), false);
  assert.equal(await remote(query(3)), undefined);
});

await test("a worker exiting mid-frame cannot turn its tail into a reply", async (t) => {
  const { dir, start } = isolate(t);
  process.env.AO_DAEMON_BACKEND = "python";
  const { remote } = await client(dir);
  writeFileSync(dir + "/python3", "#!/bin/sh\nread -r line\nprintf '{\"jsonrpc\":'\n", {
    mode: 0o700,
  });
  process.env.PATH = dir + ":" + (process.env.PATH ?? "");
  const child = start();
  await once(child.stdout, "data");
  const closed = once(child, "close");
  assert.equal(await remote(query(5)), undefined);
  await closed;
  assert.equal(existsSync(socketPath()), false);
});

await test("oversize requests fail before dispatch and the counter saturates", async (t) => {
  const { dir, start } = isolate(t);
  const { remote } = await client(dir);
  const path = socketPath();
  writeFileSync(path + ".fallbacks", "1".repeat(65535));
  assert.equal(await remote(query(1)), undefined);
  assert.equal(lstatSync(path + ".fallbacks").size, 65535);
  const child = start();
  await once(child.stdout, "data");
  const socket = createConnection(path);
  socket.write("x".repeat(1024 * 1024 + 1));
  const reply: unknown = (await once(socket, "data"))[0];
  assert.ok(String(reply).includes('"code":-32600'));
  socket.destroy();
  // A peer gone before the oversize reply must not reach the daemon as an uncaught error.
  for (let i = 0; i < 8; i++) {
    const gone = createConnection(path).on("error", () => undefined);
    await once(gone, "connect");
    const closed = new Promise((resolve) => gone.once("close", resolve));
    gone.end("x".repeat(1024 * 1024 + 1), () => gone.destroy());
    await closed;
  }
  assert.equal(await remote(query(1)), direct(query(1)));
  assert.equal(child.exitCode, null);
  assert.ok(!child.errors.includes("Daemon failed"), child.errors);
});

await test("daemon startup errors give a single actionable line", (t) => {
  const { dir, cli } = isolate(t, false);
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    idle_exit_seconds: abc\n");
  const background = spawnSync(process.execPath, [cli, "daemon"], {
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(background.status, 1);
  assert.equal(
    background.stderr,
    "action: background mode arrives with automatic spawn; run daemon --foreground\n",
  );
  const invalid = spawnSync(process.execPath, [cli, "daemon", "--foreground"], {
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stderr.trim().split("\n").length, 1);
  assert.ok(
    invalid.stderr.includes("action: set --idle-seconds or preferences.daemon.idle_exit_seconds"),
  );
  socketPath();
  chmodSync(dir + "/ao", 0o755);
  for (const [idle, repair] of [
    ["-1", "--idle-seconds"],
    ["42", "; action: chmod 700 " + dir + "/ao"],
  ] as const) {
    const result = spawnSync(
      process.execPath,
      [cli, "daemon", "--foreground", "--idle-seconds", idle],
      {
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim().split("\n").length, 1);
    assert.ok(result.stderr.includes("; action:") && result.stderr.includes(repair), result.stderr);
  }
});

await test("source shutdown drains a keyed write despite SIGTERM", async (t) => {
  const { dir, start, cli } = isolate(t);
  process.env.AO_DAEMON_BACKEND = "python";
  const { remote } = await client(dir);
  const gate = createServer();
  gate.listen(dir + "/gate");
  await once(gate, "listening");
  t.after(() => {
    gate.close();
  });
  const bridge = dir + "/engine/bridge.py";
  writeFileSync(
    bridge,
    readFileSync(bridge, "utf8").replace(
      "reply = dispatch(raw, script, dispatcher, cwd=cwd)",
      `import socket
                with socket.socket(socket.AF_UNIX) as gate:
                    gate.settimeout(10)
                    gate.connect("${dir}/gate")
                    assert not sys.stdin.buffer.read()
                    gate.sendall(b"draining")
                    gate.recv(1)
                reply = dispatch(raw, script, dispatcher, cwd=cwd)`,
    ),
  );
  const child = start();
  const signal = AbortSignal.timeout(10_000); // timeout-contract: drain the keyed write and stop before idle exit
  await once(child.stdout, "data", { signal });
  const health = await remote(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.health" }));
  assert.ok(health !== undefined);
  const { result } = JSON.parse(health) as { result: { worker_pid: number } };
  const closed = once(child, "close", { signal });
  const connected = once(gate, "connection", { signal });
  const ledger = dir + "/drain.jsonl";
  const pending = remote(mutation(ledger));
  const socket = (await connected)[0] as import("node:net").Socket;
  const draining = once(socket, "data", { signal });
  writeFileSync(cli, "\n", { flag: "a" });
  await draining;
  child.kill("SIGTERM");
  socket.end();
  await closed;
  await pending;
  assert.equal(child.exitCode, 0, child.errors);
  assert.throws(() => process.kill(result.worker_pid, 0), { code: "ESRCH" });
  assert.ok(existsSync(ledger));
  assert.ok(child.errors.includes("Source changed"));
  assert.ok(!child.errors.includes("BrokenPipeError"));
});

await test("rejected hellos cannot keep the daemon alive", async (t) => {
  const { start } = isolate(t);
  const child = start("1");
  const signal = AbortSignal.timeout(10_000); // timeout-contract: bound idle exit despite repeated rejected hellos
  await once(child.stdout, "data", { signal });
  const closed = once(child, "close", { signal });
  const send = () => {
    const socket = createConnection(socketPath());
    socket.on("error", () => socket.destroy());
    socket.resume();
    socket.end('{"jsonrpc":"2.0","id":0,"method":"daemon.hello"}\n');
  };
  send();
  const timer = setInterval(send, 100);
  try {
    await closed;
    assert.equal(child.exitCode, 0);
  } finally {
    clearInterval(timer);
  }
});
