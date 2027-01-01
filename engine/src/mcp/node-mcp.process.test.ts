import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import {
  assets,
  cwd,
  effects,
  home,
  key,
  options,
  receipt,
  state,
} from "../../tooling/tests/rpc-key-fixture.ts";
import { transportSend } from "./proxy.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const entry = fileURLToPath(new URL("./entry.ts", import.meta.url));
const isolated = { AO_ENGINE: undefined, PATH: home };

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const json = (value: unknown): Json => {
  assert.ok(isRecord(value), "expected an object");
  return value;
};

const call = (id: number, name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

function ensureIsolated(): { isolatedCli: string; isolatedEntry: string } {
  if (!existsSync(join(home, "engine", "src"))) {
    mkdirSync(join(home, "engine"));
    const skill = join(home, "skills", "agent-orchestration");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), '---\nmetadata:\n  version: "1.2.3"\n---\n');
    symlinkSync(
      new URL("../../../skills/agent-orchestration/catalog.yaml", import.meta.url),
      join(skill, "catalog.yaml"),
    );
    for (const name of ["src", "contracts", "package.json"])
      symlinkSync(new URL("../../" + name, import.meta.url), join(home, "engine", name));
  }
  return {
    isolatedCli: join(home, "engine", "src", "cli.ts"),
    isolatedEntry: join(home, "engine", "src", "mcp", "entry.ts"),
  };
}

function workerHook(extra = ""): string {
  const source = `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      if (process.env.TRACE) appendFileSync(process.env.TRACE, "w");
      ${extra}
    }`;
  return "--import=data:text/javascript," + encodeURIComponent(source);
}

function substitute(module: string, source: string): string {
  const hook = `import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      if (url.endsWith(${JSON.stringify(module)}))
        return { format: "module", source: ${JSON.stringify(source)}, shortCircuit: true };
      return next(url, context);
    }});`;
  return "--import=data:text/javascript," + encodeURIComponent(hook);
}

function runSession(
  messages: unknown[],
  env: NodeJS.ProcessEnv = {},
  viaCli = false,
  workdir = cwd,
): {
  status: number | null;
  stdout: string;
  stderr: string;
  replies: Map<unknown, Json>;
  rawReplies: Json[];
} {
  const alone = env.PATH === home;
  const paths = alone ? ensureIsolated() : { isolatedCli: cli, isolatedEntry: entry };
  const argv = viaCli ? [paths.isolatedCli, "mcp"] : [paths.isolatedEntry];
  const nodeOpts = [
    alone ? "--preserve-symlinks --preserve-symlinks-main" : "",
    env.NODE_OPTIONS ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  const input =
    messages.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("\n") +
    "\n";
  const run = spawnSync(process.execPath, argv, {
    ...options,
    cwd: workdir,
    env: {
      ...options.env,
      AO_ENGINE: "python",
      XDG_RUNTIME_DIR: home,
      AO_NO_DAEMON: "1",
      ...env,
      NODE_OPTIONS: nodeOpts,
    },
    encoding: "utf8",
    input,
  });
  assert.ifError(run.error);
  const replies = new Map<unknown, Json>();
  const rawReplies: Json[] = [];
  for (const line of run.stdout.split("\n").filter((row) => row !== "")) {
    const parsed = json(JSON.parse(line));
    rawReplies.push(parsed);
    if ("result" in parsed && isRecord(parsed.result)) replies.set(parsed.id, parsed.result);
  }
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, replies, rawReplies };
}

function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      { method: "POST", headers: { "Content-Type": "application/json", ...headers }, agent: false },
      (res) => {
        let data = "";
        res.setEncoding("utf8").on("data", (chunk: string) => {
          data += chunk;
        });
        res.once("end", () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.once("error", reject);
    req.end(JSON.stringify(body));
  });
}

void test("the default engine answers eligible stdio MCP calls without Python via entry and cli", () => {
  const plan = join(state, "plans", "harvest.md");
  const messages = [
    "{",
    { jsonrpc: "2.0", id: [], method: "tools/list" },
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    call(2, "orch_query", { op: "plan_check", plan }),
    call(3, "orch_query", { op: "policy", repo: home }),
    call(4, "orch_query", { op: "history", limit: 1 }),
    call(5, "orch_query", { op: "describe", name: "plan_check" }),
    {
      jsonrpc: "2.0",
      id: 6,
      method: "resources/read",
      params: { uri: "orch://plans/orchard/harvest" },
    },
  ];
  const python = runSession(messages, {}, false, home);
  assert.equal(python.status, 0, python.stderr);
  assert.equal(python.rawReplies.length, 8);
  assert.equal(json(python.rawReplies[0]?.error).code, -32700);
  assert.equal(json(python.rawReplies[1]?.error).code, -32600);
  for (const viaCli of [false, true]) {
    const ts = runSession(messages, isolated, viaCli, home);
    assert.equal(ts.status, 0, ts.stderr);
    assert.equal(ts.rawReplies.length, python.rawReplies.length);
    for (const id of [2, 3, 4, 5, 6]) assert.deepEqual(ts.replies.get(id), python.replies.get(id));
  }
});

void test("TS is the default and honors caller and per-call runtime pins", () => {
  const trace = join(home, "trace");
  const plan = join(state, "plans", "harvest.md");
  const planCall = [call(1, "orch_query", { op: "plan_check", plan })];
  const policyCall = [call(1, "orch_query", { op: "policy", repo: home })];
  const checkUnavailable = (env: NodeJS.ProcessEnv, msgs = planCall) => {
    writeFileSync(trace, "");
    const res = runSession(msgs, { ...env, PATH: home, TRACE: trace, NODE_OPTIONS: workerHook() });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.replies.get(1)?.isError, true);
    assert.ok(
      String(json(res.replies.get(1)?.structuredContent).stderr).startsWith(
        "action: the call did not finish",
      ),
    );
    assert.equal(readFileSync(trace, "utf8"), "");
  };
  checkUnavailable({});
  checkUnavailable({ AO_ENGINE: "python" });
  const unknown = runSession(planCall, { ...isolated, AO_ENGINE: "TS" });
  assert.equal(unknown.replies.get(1)?.isError, true);
  assert.ok(
    String(json(unknown.replies.get(1)?.structuredContent).stderr).includes("unset AO_ENGINE"),
  );
  for (const AO_ENGINE of [undefined, "ts"]) {
    checkUnavailable({ AO_ENGINE, PYTHONIOENCODING: "ascii" });
    checkUnavailable({ AO_ENGINE, AO_DAEMON_BACKEND: "python" });
  }
  writeFileSync(assets, "preferences:\n  runtime:\n    engine: hybrid\n");
  assert.equal(runSession(planCall, isolated).replies.get(1)?.isError, false);

  const pinYaml = join(cwd, "pin.yaml");
  writeFileSync(pinYaml, "preferences:\n  runtime:\n    engine: python\n");
  for (const extra of [
    ["--assets", "pin.yaml"],
    ["--assets=pin.yaml"],
    ["--assets="],
    ["--assets"],
  ]) {
    checkUnavailable({ AO_ENGINE: "ts" }, [
      call(1, "orch_query", { op: "plan_check", plan, extra }),
    ]);
  }

  writeFileSync(assets, "preferences:\n  runtime:\n    engine: python\n");
  const tsYaml = join(cwd, "ts.yaml");
  writeFileSync(tsYaml, "preferences:\n  runtime:\n    engine: ts\n");
  checkUnavailable({ AO_ENGINE: "ts" });
  checkUnavailable({ AO_ENGINE: "ts" }, [
    call(1, "orch_query", { op: "plan_check", plan, extra: ["--assets", "ts.yaml"] }),
  ]);

  writeFileSync(assets, "preferences:\n  runtime:\n    slice_overrides:\n      policy: python\n");
  checkUnavailable({ AO_ENGINE: "ts" }, policyCall);
  writeFileSync(trace, "");
  const unpinned = runSession(planCall, { ...isolated, TRACE: trace, NODE_OPTIONS: workerHook() });
  assert.equal(unpinned.status, 0, unpinned.stderr);
  assert.equal(unpinned.replies.get(1)?.isError, false);
  assert.equal(readFileSync(trace, "utf8"), "w");
});

void test("forced usage color stays on Python unless NO_COLOR is nonempty", () => {
  const trace = join(home, "trace");
  const cases = [
    call(1, "orch_query", { op: "plan_check", plan: "missing.md" }),
    call(1, "orch_query", { op: "policy", extra: ["--idempotency-key"] }),
  ];
  for (const msg of cases) {
    for (const color of [{ FORCE_COLOR: "1" }, { FORCE_COLOR: "0", NO_COLOR: "" }]) {
      const python = runSession([msg], color);
      writeFileSync(trace, "");
      const ts = runSession([msg], {
        ...color,
        AO_ENGINE: "ts",
        TRACE: trace,
        NODE_OPTIONS: workerHook(),
      });
      assert.deepEqual(ts.replies.get(1), python.replies.get(1));
      assert.equal(readFileSync(trace, "utf8"), "");
    }
    const plain = { FORCE_COLOR: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
    const expected = runSession([msg], plain);
    writeFileSync(trace, "");
    const tsPlain = runSession([msg], {
      ...plain,
      ...isolated,
      TRACE: trace,
      NODE_OPTIONS: workerHook(),
    });
    assert.deepEqual(tsPlain.replies.get(1), expected.replies.get(1));
    assert.equal(readFileSync(trace, "utf8"), "w");
  }
});

void test("keyed log and item mutations run without Python and replay across runtimes", () => {
  const logCall = [
    call(1, "orch_mutate", {
      op: "log",
      event: "friction",
      ref: "item-7",
      note: "one line",
      repo: "orchard",
      idempotency_key: key,
    }),
  ];
  const tsLog = runSession(logCall, isolated);
  if (!existsSync("/usr/bin/flock")) {
    assert.equal(tsLog.replies.get(1)?.isError, true);
    assert.equal(effects(), 0);
    assert.equal(existsSync(receipt()), false);
    return;
  }
  assert.equal(tsLog.status, 0, tsLog.stderr);
  assert.equal(tsLog.replies.get(1)?.isError, false);
  assert.equal(effects(), 1);
  assert.deepEqual(runSession(logCall).replies.get(1), tsLog.replies.get(1));
  assert.equal(effects(), 1);

  const plan = join(state, "plans", "harvest.md");
  unlinkSync(plan + ".dispatch.json");
  writeFileSync(join(home, "git"), "#!/bin/sh\nexit 128\n", { mode: 0o700 });
  const itemCall = [
    call(2, "orch_mutate", {
      op: "item",
      plan: "harvest",
      item: "item-7",
      state: "in progress",
      note: "otoño",
      idempotency_key: "mcp-item-key",
    }),
  ];
  const tsItem = runSession(itemCall, isolated);
  assert.equal(tsItem.status, 0, tsItem.stderr);
  assert.equal(tsItem.replies.get(2)?.isError, false);
  assert.ok(readFileSync(plan, "utf8").includes("in progress"));
  const inode = statSync(plan).ino;
  assert.deepEqual(runSession(itemCall).replies.get(2), tsItem.replies.get(2));
  assert.equal(statSync(plan).ino, inode);
});

void test("pre-effect defer falls back to Python and fails cleanly without it", () => {
  const trace = join(home, "trace");
  const messages = [
    call(1, "orch_query", { op: "board", extra: ["--fixture-force-python"] }),
    call(2, "orch_query", { op: "policy", extra: ["--unknown"] }),
  ];
  const python = runSession(messages);
  assert.equal(python.status, 0, python.stderr);
  writeFileSync(trace, "");
  const ts = runSession(messages, {
    AO_ENGINE: "hybrid",
    TRACE: trace,
    NODE_OPTIONS: workerHook(),
  });
  assert.equal(ts.status, 0, ts.stderr);
  assert.equal(readFileSync(trace, "utf8"), "ww");
  for (const id of [1, 2]) assert.deepEqual(ts.replies.get(id), python.replies.get(id));

  const missing = runSession([messages[0]], isolated);
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.replies.get(1)?.isError, true);
  assert.deepEqual(
    missing.replies.get(1),
    runSession([messages[0]], { PATH: home }).replies.get(1),
  );
});

void test("damaged worker reply, bad defer framing, and timeout are terminal without retrying Python", async () => {
  const pyLog = join(home, "py-called");
  writeFileSync(join(home, "python3"), `#!/bin/sh\necho py >> ${JSON.stringify(pyLog)}\nexit 1\n`, {
    mode: 0o700,
  });
  const messages = [
    call(1, "orch_query", { op: "policy", repo: home }),
    { jsonrpc: "2.0", id: 2, method: "ping" },
  ];
  for (const hook of [
    'process.stdout.write("{"); process.exit(0);',
    'process.stdout.write(\'{"status":"defer"}\\n\'); process.exit(1);',
    'process.stdout.write(\'{"status":"defer"}\\r\\n\'); process.exit(0);',
  ]) {
    const broken = runSession(messages, { AO_ENGINE: "ts", NODE_OPTIONS: workerHook(hook) });
    assert.equal(broken.status, 0, broken.stderr);
    assert.equal(broken.replies.get(1)?.isError, true);
    assert.deepEqual(broken.replies.get(2), {});
    assert.equal(existsSync(pyLog), false);
  }

  const slow = runSession(messages, {
    AO_ENGINE: "ts",
    AO_MCP_CALL_TIMEOUT_MS: "1000",
    NODE_OPTIONS: workerHook("setInterval(() => undefined, 1000);"),
  });
  assert.equal(slow.status, 0, slow.stderr);
  assert.equal(slow.replies.get(1)?.isError, true);
  assert.deepEqual(slow.replies.get(2), {});
  assert.equal(existsSync(pyLog), false);

  await assert.rejects(
    transportSend(0, { ...options.env, AO_ENGINE: "ts" })({
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "policy", argv: ["--repo=" + home] },
    }),
    { message: "timeout" },
  );
  assert.equal(existsSync(pyLog), false);
});

void test("late Python reply after valid defer is rejected past the shared deadline", async () => {
  const pyMarker = join(home, "late-py");
  writeFileSync(
    join(home, "python3"),
    `#!/bin/sh\necho py >> ${JSON.stringify(pyMarker)}\nprintf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"status":0,"stdout":"late\\n","stderr":""}}'\n`,
    { mode: 0o700 },
  );
  const realNow = performance.now.bind(performance);
  performance.now = () => (existsSync(pyMarker) ? 30_500 : 0);
  try {
    await assert.rejects(
      transportSend(30_000, { ...options.env, AO_ENGINE: "ts" })({
        jsonrpc: "2.0",
        id: 1,
        method: "query",
        params: { command: "board", argv: ["--json"] },
      }),
      { message: "timeout" },
    );
  } finally {
    performance.now = realNow;
  }
  assert.equal(existsSync(pyMarker), true);
});

void test("enabled daemon keeps query and keyed mutation routing while unkeyed mutate uses TS", () => {
  writeFileSync(assets, "preferences:\n  daemon:\n    mode: on\n");
  const plan = join(state, "plans", "harvest.md");
  const daemonMock =
    'export function remote() { return \'{"jsonrpc":"2.0","id":1,"result":{"status":0,"stdout":"daemon sentinel\\\\n","stderr":""}}\'; }';
  const messages = [
    call(1, "orch_query", { op: "plan_check", plan }),
    call(2, "orch_mutate", {
      op: "log",
      event: "friction",
      ref: "item-7",
      note: "one line",
      repo: "orchard",
      idempotency_key: key,
    }),
    call(3, "orch_query", { op: "policy", repo: home }),
  ];
  const res = runSession(
    messages,
    {
      ...isolated,
      AO_NO_DAEMON: "0",
      NODE_OPTIONS: substitute("/daemon-checkout.ts", daemonMock),
    },
    false,
    home,
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(json(res.replies.get(1)?.structuredContent).stdout, "daemon sentinel\n");
  assert.equal(json(res.replies.get(2)?.structuredContent).stdout, "daemon sentinel\n");
  assert.equal(effects(), 0);
  const policy = json(res.replies.get(3)?.structuredContent);
  assert.equal(policy.status, 0);
  assert.equal(policy.stdout, "ok: no policy found (defaults apply)\n");
});

void test("HTTP MCP runs unkeyed mutations without Python by default", async (t) => {
  const { isolatedCli } = ensureIsolated();
  const plan = join(state, "plans", "harvest.md");
  const pidLog = join(home, "http-worker-pids");
  const expected = runSession(
    [
      call(1, "orch_query", { op: "plan_check", plan }),
      call(2, "orch_query", { op: "policy", repo: home }),
    ],
    {},
    false,
    home,
  );
  const readPids = () =>
    readFileSync(pidLog, "utf8")
      .split("\n")
      .filter((line) => line !== "");
  const startDaemon = async (extraEnv: NodeJS.ProcessEnv) => {
    writeFileSync(pidLog, "");
    const pidHook = workerHook(
      'if (process.env.PID_LOG) appendFileSync(process.env.PID_LOG, String(process.pid) + "\\n");',
    );
    const child = spawn(
      process.execPath,
      [isolatedCli, "daemon", "--foreground", "--http-port=0"],
      {
        cwd: home,
        env: {
          ...options.env,
          PATH: home,
          XDG_RUNTIME_DIR: home,
          AO_NO_DAEMON: "0",
          PID_LOG: pidLog,
          NODE_OPTIONS: `--preserve-symlinks --preserve-symlinks-main ${pidHook}`,
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = once(child, "close", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
      child.kill();
      await done;
    };
    t.after(stop);
    await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
    const runtime = json(JSON.parse(readFileSync(join(home, "ao", "orchd.runtime.json"), "utf8")));
    return {
      pid: String(child.pid),
      url: String(runtime.http_url),
      token: String(runtime.token),
      stop,
    };
  };
  const sendHttp = async (
    srv: { url: string; token: string },
    id: number,
    args: Record<string, unknown>,
  ) => {
    const body = {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "orch_query",
        arguments: args,
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
      },
    };
    const reply = await postJson(
      srv.url,
      {
        Authorization: "Bearer " + srv.token,
        "Mcp-Method": "tools/call",
        "Mcp-Name": "orch_query",
        "MCP-Protocol-Version": "2026-07-28",
      },
      body,
    );
    assert.equal(reply.status, 200, reply.body);
    return json(json(JSON.parse(reply.body)).result);
  };

  const withTs = await startDaemon({ AO_ENGINE: "ts" });
  const planRes = await sendHttp(withTs, 1, { op: "plan_check", plan });
  assert.deepEqual(planRes.structuredContent, expected.replies.get(1)?.structuredContent);
  assert.deepEqual(readPids(), []);
  const policyRes = await sendHttp(withTs, 2, { op: "policy", repo: home });
  assert.deepEqual(policyRes.structuredContent, expected.replies.get(2)?.structuredContent);
  const afterUnkeyed = readPids();
  assert.equal(afterUnkeyed.length, 1);
  assert.notEqual(afterUnkeyed[0], withTs.pid);
  await withTs.stop();

  const defaultOnly = await startDaemon({});
  const safeRes = await sendHttp(defaultOnly, 3, { op: "plan_check", plan });
  assert.deepEqual(safeRes.structuredContent, expected.replies.get(1)?.structuredContent);
  assert.deepEqual(readPids(), []);
  const unkeyedRes = await sendHttp(defaultOnly, 4, { op: "policy", repo: home });
  assert.deepEqual(unkeyedRes.structuredContent, expected.replies.get(2)?.structuredContent);
  assert.equal(readPids().length, 1);
  await defaultOnly.stop();

  const restricted = await startDaemon({ AO_ENGINE: "hybrid", AO_ALLOW_PYTHON: "0" });
  const hybrid = await sendHttp(restricted, 5, { op: "plan_check", plan });
  assert.deepEqual(hybrid.structuredContent, expected.replies.get(1)?.structuredContent);
  const deferred = await sendHttp(restricted, 6, { op: "board" });
  assert.equal(deferred.isError, true);
  assert.ok(String(json(deferred.structuredContent).stderr).includes("unset AO_ALLOW_PYTHON"));
  assert.equal(readPids().length, 2);
  await restricted.stop();

  for (const [engine, action] of [
    ["python", "remove the Python engine pin"],
    ["future", "unset AO_ENGINE"],
  ] as const) {
    const refused = await startDaemon({
      AO_DAEMON_BACKEND: "ts",
      AO_ENGINE: engine,
      AO_ALLOW_PYTHON: "0",
    });
    const response = await sendHttp(refused, 7, { op: "plan_check", plan });
    assert.equal(response.isError, true);
    assert.ok(String(json(response.structuredContent).stderr).includes(action));
    assert.deepEqual(readPids(), []);
    await refused.stop();
  }
});
